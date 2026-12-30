// Offline, one-way selection. Never infer a service snapshot from a profile YAML file.
import path from "node:path";
import { open } from "node:fs/promises";
import { DEFAULT_POLICY, resolvePolicyFilePath } from "./policy-store.js";
import { importLegacyData, LEGACY_IMPORT_MARKER } from "./legacy-import.js";
import { atomicJson, readOptional, revision, stateError, withFileLock } from "./state-io.js";

export function decodePolicy(text) {
	let doc;
	try { doc = JSON.parse(text.replace(/^\uFEFF/u, "")); }
	catch { throw stateError("invalid-policy", "invalid policy JSON"); }
	if (!doc || doc.schema !== 1 || !doc.policy || typeof doc.policy !== "object" || Array.isArray(doc.policy)) throw stateError("invalid-policy", "policy file has no policy object or unsupported schema");
	const p = doc.policy;
	const marker = doc.authority;
	if (marker !== undefined && (marker?.backend !== "file" || marker.schema !== 1 || !["file", "settings", "legacy"].includes(marker.source)
		|| !/^[a-f0-9]{64}$/u.test(marker.fromRev) || !/^[a-f0-9]{64}$/u.test(marker.importedDigest) || !Number.isFinite(Date.parse(marker.at)))) throw stateError("invalid-authority");
	for (const key of Object.keys(DEFAULT_POLICY)) {
		if (!(key in p)) continue;
		const sample = DEFAULT_POLICY[key];
		if (p[key] === null || typeof p[key] !== typeof sample || Array.isArray(p[key]) !== Array.isArray(sample)) throw stateError("invalid-policy", `invalid ${key}`);
	}
	if (p.receiveMode !== undefined && !["ask", "reject", "accept"].includes(p.receiveMode)) throw stateError("invalid-policy");
	for (const key of ["trustedSenders", "blockedSenders", "rememberTargets"]) {
		if (p[key]?.some(id => typeof id !== "string" || !id)) throw stateError("invalid-policy", `invalid ${key}`);
	}
	for (const key of ["pairs", "blocks"]) for (const pair of p[key] ?? []) {
		if (typeof pair?.a !== "string" || !pair.a || typeof pair.b !== "string" || !pair.b || (key === "blocks" && ![pair.a, pair.b].includes(pair.by))) throw stateError("invalid-policy", `invalid ${key}`);
		if (key === "pairs" && ((pair.provisional !== undefined && typeof pair.provisional !== "boolean") || (pair.provisional && !(Number.isFinite(pair.expiresAt) && pair.expiresAt > 0)))) throw stateError("invalid-policy", "invalid provisional pair");
	}
	return doc;
}

// The marker is in the envelope, not the policy key set. One rename commits both.
function fileAuthority(source, fromRev, policy) {
	return { schema: 1, backend: "file", source, fromRev, importedDigest: revision(policy), at: new Date().toISOString() };
}

export async function migratePolicy({ sources, source, settingsFile, expectedRev, apply = false } = {}) {
	const info = resolvePolicyFilePath(sources);
	if (!info.ok || !path.isAbsolute(info.file)) throw stateError("no-home");
	if (apply && (!expectedRev || !source)) throw stateError("revision-conflict");
	if (settingsFile && !path.relative(info.file, path.resolve(settingsFile))) throw stateError("export-is-target");
	const run = async () => {
		const raw = readOptional(info.file);
		const current = raw === null ? null : decodePolicy(raw);
		const exported = settingsFile ? readOptional(settingsFile) : null;
		if (settingsFile && exported === null) throw stateError("missing-export");
		const settings = exported === null ? null : decodePolicy(exported);
		const marker = readOptional(path.join(info.dir, LEGACY_IMPORT_MARKER));
		const legacy = importLegacyData({ sources, dryRun: true });
		const prior = marker === null ? readOptional(path.join(path.dirname(info.dir), "team-link", "policy.json")) : null;
		const selected = source ?? (current ? "file" : settings ? "settings" : "legacy");
		const rev = revision([info.file, selected, raw, exported, marker, prior, legacy.status, legacy.consents?.sha256]);
		const report = { rev, source: selected, target: info.file, legacy: legacy.status, hasSettingsExport: !!settings };
		if (!["settings", "legacy", "file"].includes(selected)) throw stateError("invalid-source");
		if (current?.authority) return { ...report, status: "already-selected", source: current.authority.source };
		const conflict = !current?.authority && (current?.foldedAt || (current && settings && revision(current.policy) !== revision(settings.policy)) || (prior !== null && (current || settings)));
		if (conflict && !source) return { ...report, status: "needs-review" };
		if (selected === "legacy" && (legacy.status !== "dry-run" || !legacy.policy.present || current)) return { ...report, status: legacy.status === "no-legacy-source" ? "empty" : "needs-review" };
		if ((selected === "settings" && !settings) || (selected === "file" && !current)) throw stateError("missing-source");
		if (!apply) return { ...report, status: "dry-run", conflict: !!conflict };
		if (!source || !expectedRev || expectedRev !== rev) throw stateError("revision-conflict");
		let doc = selected === "file" ? current : settings;
		if (selected === "legacy") {
			const original = JSON.parse(prior.replace(/^\uFEFF/u, ""));
			decodePolicy(JSON.stringify({ schema: 1, policy: Object.hasOwn(original, "policy") ? original.policy : original }));
			const imported = importLegacyData({ sources });
			if (imported.status !== "imported") throw stateError("legacy-import-failed", imported.status);
			doc = decodePolicy(readOptional(info.file));
		} else if (raw !== null) {
			const backup = `${info.file}.before-${rev}`;
			if (readOptional(backup) === null) {
				const fd = await open(backup, "wx", 0o600);
				try { await fd.writeFile(raw); await fd.sync(); } finally { await fd.close(); }
			}
			if (readOptional(backup) !== raw) throw stateError("backup-conflict");
		}
		if (selected !== "legacy" && readOptional(info.file) !== raw) throw stateError("revision-conflict");
		if (settingsFile && readOptional(settingsFile) !== exported) throw stateError("revision-conflict");
		const target = { ...doc, authority: fileAuthority(selected, rev, doc.policy), savedAt: new Date().toISOString() };
		await atomicJson(info.file, target);
		if (revision(decodePolicy(readOptional(info.file))) !== revision(target)) throw stateError("verify-failed");
		return { ...report, status: "applied" };
	};
	return apply ? withFileLock(info.file, run) : run();
}
