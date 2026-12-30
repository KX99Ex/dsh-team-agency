// One-time, read-only import of the legacy dsh-team-link data directory into
// the new dsh-team-agency directory. Old files are never modified or deleted.
//
// Source:  <DSH_HOME or ~/.dsh>/team-link/{policy.json,revive-consents.json,forensics}
// Target:  <DSH_HOME or ~/.dsh>/team-agency/{policy.json,revive-consents.json,forensics}
//
// Semantics:
//   - first startup / explicit script imports once; a marker in the target dir makes it idempotent;
//   - dry-run only reads and returns a report, writing nothing;
//   - imported policy keeps teams/roles/pairs/blackboards metadata and legacy `team-link-` session ids;
//   - watchdogs are intentionally dropped (empty array); sections.resources is forced off;
//     autoWatchdog is forced off (fresh defaults for the new fork);
//   - old files/directories are left untouched;
//   - if the target already has data but no import marker, the import refuses to overwrite it.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DEFAULT_POLICY, resolvePolicyFilePath } from "./policy-store.js";

export const LEGACY_DIR_NAME = "team-link";
export const LEGACY_SESSION_PREFIX = "team-link-";
export const AGENCY_SESSION_PREFIX = "team-agency-";
export const LEGACY_IMPORT_MARKER = "legacy-import.json";
export const LEGACY_IMPORT_SCHEMA = 1;
export const POLICY_FILE_SCHEMA = 1;

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function readJsonFile(file) {
	const text = fs.readFileSync(file, "utf8");
	return JSON.parse(text.replace(/^\uFEFF/u, ""));
}

function isDir(p) {
	try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
	try { return fs.statSync(p).isFile(); } catch { return false; }
}

function nonEmptyDir(p) {
	if (!isDir(p)) return false;
	try { return fs.readdirSync(p).length > 0; } catch { return false; }
}

function resolveImportPaths(options = {}) {
	if (typeof options.sourceDir === "string" && options.sourceDir.trim() !== "" && typeof options.targetDir === "string" && options.targetDir.trim() !== "") {
		const sourceDir = path.resolve(options.sourceDir.trim());
		const targetDir = path.resolve(options.targetDir.trim());
		return pathsFromDirs(sourceDir, targetDir);
	}
	const resolved = resolvePolicyFilePath(options.sources);
	if (!resolved.ok) return { ok: false, reason: resolved.reason };
	const targetDir = path.resolve(resolved.dir);
	const sourceDir = path.join(path.dirname(targetDir), LEGACY_DIR_NAME);
	return pathsFromDirs(sourceDir, targetDir);
}

function pathsFromDirs(sourceDir, targetDir) {
	const base = path.basename(targetDir).toLowerCase();
	if (base !== "team-agency") {
		return { ok: false, reason: `target dir must be named team-agency (got ${targetDir})` };
	}
	return {
		ok: true,
		sourceDir,
		targetDir,
		sourcePolicy: path.join(sourceDir, "policy.json"),
		sourceConsents: path.join(sourceDir, "revive-consents.json"),
		sourceForensics: path.join(sourceDir, "forensics"),
		targetPolicy: path.join(targetDir, "policy.json"),
		targetConsents: path.join(targetDir, "revive-consents.json"),
		targetForensics: path.join(targetDir, "forensics"),
		marker: path.join(targetDir, LEGACY_IMPORT_MARKER),
	};
}

/** Count legacy-prefixed session ids in teams[].roles[].current/history (read-only report). */
export function countLegacySessions(policy) {
	let current = 0;
	let history = 0;
	const examples = [];
	if (!Array.isArray(policy?.teams)) return { current, history, total: 0, examples };
	for (const team of policy.teams) {
		const roles = Array.isArray(team?.roles) ? team.roles : [];
		for (const role of roles) {
			if (typeof role?.current === "string" && role.current.startsWith(LEGACY_SESSION_PREFIX)) current += 1;
			if (Array.isArray(role?.history)) {
				for (const row of role.history) {
					if (typeof row?.session === "string" && row.session.startsWith(LEGACY_SESSION_PREFIX)) history += 1;
				}
			}
			if (examples.length < 8) {
				if (typeof role?.current === "string" && role.current.startsWith(LEGACY_SESSION_PREFIX)) examples.push(role.current);
				if (Array.isArray(role?.history)) for (const row of role.history) {
					if (examples.length < 8 && typeof row?.session === "string" && row.session.startsWith(LEGACY_SESSION_PREFIX)) examples.push(row.session);
				}
			}
		}
	}
	return { current, history, total: current + history, examples };
}

function scanForensicsTree(root) {
	if (!isDir(root)) return { exists: false, boots: 0, dirs: 0, files: 0, bytes: 0, symlinks: 0, entries: [] };
	let boots = 0;
	for (const name of fs.readdirSync(root)) {
		try { if (fs.lstatSync(path.join(root, name)).isDirectory()) boots += 1; } catch { /* best effort */ }
	}
	let dirs = 0;
	let files = 0;
	let bytes = 0;
	let symlinks = 0;
	const entries = [];
	const walk = (abs, rel) => {
		const st = fs.lstatSync(abs);
		if (st.isSymbolicLink()) { symlinks += 1; return; }
		if (st.isDirectory()) {
			dirs += 1;
			if (rel !== "") entries.push({ rel, type: "dir" });
			for (const name of fs.readdirSync(abs)) walk(path.join(abs, name), rel === "" ? name : `${rel}/${name}`);
			return;
		}
		if (st.isFile()) {
			files += 1;
			bytes += st.size;
			entries.push({ rel, type: "file", bytes: st.size });
		}
	};
	walk(root, "");
	return { exists: true, boots, dirs, files, bytes, symlinks, entries };
}

function copyForensicsTree(sourceRoot, targetRoot) {
	const copied = [];
	const walk = (src, dst, rel) => {
		const st = fs.lstatSync(src);
		if (st.isSymbolicLink()) return;
		if (st.isDirectory()) {
			fs.mkdirSync(dst, { recursive: true });
			for (const name of fs.readdirSync(src)) walk(path.join(src, name), path.join(dst, name), rel ? `${rel}/${name}` : name);
			return;
		}
		if (st.isFile()) {
			fs.mkdirSync(path.dirname(dst), { recursive: true });
			fs.copyFileSync(src, dst);
			copied.push({ rel, dst });
		}
	};
	walk(sourceRoot, targetRoot, "");
	return copied;
}

function writeAtomicSync(file, data) {
	const tmp = `${file}.tmp-import-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, data);
	let handle = null;
	try {
		handle = fs.openSync(tmp, "r+");
		fs.fsyncSync(handle);
		fs.closeSync(handle);
		handle = null;
		fs.renameSync(tmp, file);
	} catch (error) {
		if (handle !== null) try { fs.closeSync(handle); } catch { /* ignore */ }
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw error;
	}
}

function baseReport(paths, options) {
	return {
		schema: LEGACY_IMPORT_SCHEMA,
		dryRun: options.dryRun === true,
		sourceDir: paths.sourceDir,
		targetDir: paths.targetDir,
		sourceFiles: {
			policy: paths.sourcePolicy,
			consents: paths.sourceConsents,
			forensics: paths.sourceForensics,
		},
		targetFiles: {
			policy: paths.targetPolicy,
			consents: paths.targetConsents,
			forensics: paths.targetForensics,
			marker: paths.marker,
		},
	};
}

/**
 * Import legacy data once. Synchronous by design: it runs at the very start of
 * `apply` before the policy store or forensics controller creates any target file.
 * @param {{dryRun?: boolean, sources?: object, sourceDir?: string, targetDir?: string, now?: number}} options
 */
export function importLegacyData(options = {}) {
	const paths = resolveImportPaths(options);
	if (!paths.ok) return { schema: LEGACY_IMPORT_SCHEMA, dryRun: options.dryRun === true, status: "no-path", reason: paths.reason };
	const report = baseReport(paths, options);
	const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
	const nowIso = new Date(now).toISOString();

	// 1) Idempotency marker first: never rewrite after a completed import.
	if (isFile(paths.marker)) {
		let marker = null;
		try { marker = readJsonFile(paths.marker); } catch { marker = null; }
		return { ...report, status: "already-imported", importedAt: marker?.importedAt ?? null, marker: paths.marker };
	}

	// 2) Source presence.
	const sourcePolicyExists = isFile(paths.sourcePolicy);
	const sourceConsentsExists = isFile(paths.sourceConsents);
	const sourceForensicsExists = isDir(paths.sourceForensics);
	if (!sourcePolicyExists && !sourceConsentsExists && !sourceForensicsExists) {
		return { ...report, status: "no-legacy-source", actions: [] };
	}

	// 3) Never overwrite a target that already has data.
	if (isFile(paths.targetPolicy) || isFile(paths.targetConsents) || nonEmptyDir(paths.targetForensics)) {
		return {
			...report, status: "target-in-use",
			reason: "target directory already has data without a legacy-import marker; refusing to overwrite or merge",
			actions: [],
		};
	}

	let policyDocument = null;
	let policyText = null;
	let policySourceSha256 = null;
	let droppedWatchdogs = 0;
	let droppedWatchdogEntries = [];
	let resourcesPreviouslyEnabled = false;
	let preservedLegacySessions = { current: 0, history: 0, total: 0, examples: [] };
	let normalizedPolicy = null;
	if (sourcePolicyExists) {
		let raw;
		let doc;
		try {
			raw = fs.readFileSync(paths.sourcePolicy);
			policySourceSha256 = sha256(raw);
			doc = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/u, ""));
		} catch (error) {
			return { ...report, status: "error", reason: `legacy policy.json cannot be read/parsed: ${error instanceof Error ? error.message : String(error)}` };
		}
		let src;
		if (doc !== null && typeof doc === "object" && !Array.isArray(doc) && doc.policy !== null && typeof doc.policy === "object" && !Array.isArray(doc.policy)) {
			src = doc.policy;
		} else if (doc !== null && typeof doc === "object" && !Array.isArray(doc)) {
			src = doc;
			doc = { foldedAt: null, policy: src };
		} else {
			return { ...report, status: "error", reason: "legacy policy.json has no policy object" };
		}
		const dropped = Array.isArray(src.watchdogs) ? src.watchdogs : [];
		droppedWatchdogs = dropped.length;
		droppedWatchdogEntries = dropped.map((entry) => ({
			id: entry?.id ?? null, team: entry?.team ?? null, origin: entry?.origin ?? null, watcherSession: entry?.watcherSession ?? null,
		}));
		// Build the new policy from DEFAULT_POLICY's key set without calling the
		// wired normalizer: the CLI script imports this module standalone (the
		// normalizer's regex/constants come from the plugin entry's wiring).
		const imported = {};
		for (const key of Object.keys(DEFAULT_POLICY)) {
			if (key === "watchdogs") imported.watchdogs = [];
			else if (key === "sections") imported.sections = { role: src.sections?.role !== false, resources: false };
			else if (key === "autoWatchdog") imported.autoWatchdog = false;
			else imported[key] = src[key] !== undefined ? JSON.parse(JSON.stringify(src[key])) : JSON.parse(JSON.stringify(DEFAULT_POLICY[key]));
		}
		resourcesPreviouslyEnabled = src.sections?.resources === true;
		preservedLegacySessions = countLegacySessions(imported);
		normalizedPolicy = imported;
		policyDocument = {
			schema: POLICY_FILE_SCHEMA,
			savedAt: nowIso,
			foldedAt: typeof doc.foldedAt === "string" ? doc.foldedAt : null,
			policy: imported,
		};
		policyText = `${JSON.stringify(policyDocument, null, 2)}\n`;
	}

	let consentsBytes = null;
	let consentsCount = null;
	let consentsCorrupt = false;
	if (sourceConsentsExists) {
		try {
			consentsBytes = fs.readFileSync(paths.sourceConsents);
			try {
				const parsed = JSON.parse(consentsBytes.toString("utf8").replace(/^\uFEFF/u, ""));
				if (Array.isArray(parsed?.consents)) consentsCount = parsed.consents.length;
				else consentsCorrupt = true;
			} catch { consentsCorrupt = true; }
		} catch (error) {
			return { ...report, status: "error", reason: `legacy revive-consents.json cannot be read: ${error instanceof Error ? error.message : String(error)}` };
		}
	}

	const forensicsScan = sourceForensicsExists ? scanForensicsTree(paths.sourceForensics) : { exists: false, boots: 0, dirs: 0, files: 0, bytes: 0, symlinks: 0, entries: [] };
	const actions = [];
	if (policyText !== null) actions.push(`import policy.json (dropped watchdogs: ${droppedWatchdogs}; resources enabled -> ${resourcesPreviouslyEnabled ? "disabled" : "already disabled"}; autoWatchdog=false; preserved legacy sessions: ${preservedLegacySessions.total})`);
	if (consentsBytes !== null) actions.push(`import revive-consents.json (entries: ${consentsCount ?? "unreadable"}, corrupt: ${consentsCorrupt})`);
	if (forensicsScan.exists) actions.push(`import forensics (boots: ${forensicsScan.boots}, files: ${forensicsScan.files}, bytes: ${forensicsScan.bytes}, symlinks skipped: ${forensicsScan.symlinks})`);

	const summary = {
		...report,
		status: report.dryRun ? "dry-run" : "would-import",
		actions,
		importedAt: nowIso,
		policy: {
			present: sourcePolicyExists,
			sourceSha256: policySourceSha256,
			outputBytes: policyText === null ? 0 : Buffer.byteLength(policyText),
			droppedWatchdogs,
			droppedWatchdogEntries,
			resourcesPreviouslyEnabled,
			resourcesAfter: false,
			autoWatchdogAfter: false,
			preservedLegacySessions,
		},
		consents: {
			present: sourceConsentsExists,
			entries: consentsCount,
			corrupt: consentsCorrupt,
			bytes: consentsBytes === null ? 0 : consentsBytes.length,
			sha256: consentsBytes === null ? null : sha256(consentsBytes),
		},
		forensics: {
			present: sourceForensicsExists,
			boots: forensicsScan.boots,
			dirs: forensicsScan.dirs,
			files: forensicsScan.files,
			bytes: forensicsScan.bytes,
			symlinksSkipped: forensicsScan.symlinks,
		},
		oldFilesUntouched: true,
	};
	if (report.dryRun) return summary;

	let created = [];
	let targetDirCreated = false;
	try {
		if (!isDir(paths.targetDir)) { fs.mkdirSync(paths.targetDir, { recursive: true }); targetDirCreated = true; }
		if (policyText !== null) {
			writeAtomicSync(paths.targetPolicy, policyText);
			created.push(paths.targetPolicy);
		}
		if (consentsBytes !== null) {
			writeAtomicSync(paths.targetConsents, consentsBytes);
			created.push(paths.targetConsents);
		}
		if (sourceForensicsExists) {
			fs.mkdirSync(paths.targetForensics, { recursive: true });
			const copied = copyForensicsTree(paths.sourceForensics, paths.targetForensics);
			created.push(paths.targetForensics);
			summary.actions.push(`copied forensics files: ${copied.length}`);
		}
		// Marker last: only a fully completed import is considered done.
		const finalReport = { ...summary, status: "imported", importedAt: nowIso, marker: paths.marker };
		const markerText = `${JSON.stringify({ ...finalReport, marker: undefined, schema: LEGACY_IMPORT_SCHEMA }, null, 2)}\n`;
		writeAtomicSync(paths.marker, markerText);
		created = [];
		return finalReport;
	} catch (error) {
		for (const p of created.reverse()) {
			try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort rollback of this run only */ }
		}
		if (targetDirCreated) try { fs.rmdirSync(paths.targetDir); } catch { /* ignore non-empty */ }
		return { ...summary, status: "error", reason: `import failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Startup hook: runs before the policy store / forensics controller write anything new. */
export function importLegacyAtStartup(ctx = null) {
	try {
		const report = importLegacyData({ dryRun: false });
		if (report.status === "imported") {
			ctx?.logger?.info?.(`dsh-team-agency: legacy import completed (${report.actions.join("; ")}) — old team-link files untouched`);
		} else if (report.status === "error") {
			ctx?.logger?.warn?.(`dsh-team-agency: legacy import failed: ${report.reason} — new plugin continues with fresh/empty data`);
		} else if (report.status === "target-in-use") {
			ctx?.logger?.warn?.(`dsh-team-agency: legacy import skipped: ${report.reason}`);
		}
		return report;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		ctx?.logger?.warn?.(`dsh-team-agency: legacy import threw: ${reason}`);
		return { schema: LEGACY_IMPORT_SCHEMA, status: "error", reason };
	}
}
