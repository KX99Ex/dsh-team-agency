// LOCAL PATCH 2026-12-27 t-47 (Abyssal local; not upstream):
// Per-session "对此会话不再询问" consent for `team_agency_recover action=revive`.
// Storage: <team-agency home>/revive-consents.json, next to policy.json — resolved with the
// same resolver as policy.json (DSH_HOME/team-agency, else homedir/.dsh/team-agency).
// File shape:
//   {"schema":1,"consents":[{"team":"...","role":"...","session":"...",
//    "grantedAt":"<ISO time>","source":"team_agency_recover:revive:userQuestions:remember",
//    "initiatedBy":"<initiating session id or empty string>"}]}
// This file is intentionally separate from policy.json (no policy schema change).
// Missing / corrupt / invalid files or entries are treated as NO consent (fail-closed).
// Revoke one session: edit the file and remove its matching team+role+session entry (keep
// valid JSON); revoke all: delete the whole file. The file is read on every revive, so a
// manual edit applies to the next revive without restarting DSH.
// Rollback this local patch: restore `recovery.js.bak-20261227` (same lib directory) over
// recovery.js, delete this file, then restart DSH. (This module is only imported by recovery.js.)
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { describeError } from "./shared.js";
import { resolvePolicyFilePath } from "./policy-store.js";

export const REVIVE_CONSENTS_FILE_NAME = "revive-consents.json";
export const REVIVE_CONSENTS_SCHEMA = 1;
export const REVIVE_CONSENTS_SOURCE = "team_agency_recover:revive:userQuestions:remember";

/** Resolve the consent file using the SAME home rule as policy.json. */
export function reviveConsentsFilePath() {
	const resolved = resolvePolicyFilePath();
	if (!resolved.ok) return { ok: false, reason: resolved.reason };
	return { ok: true, dir: resolved.dir, file: path.join(resolved.dir, REVIVE_CONSENTS_FILE_NAME), source: resolved.source };
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validConsentEntry(entry) {
	if (!isPlainObject(entry)) return false;
	for (const field of ["team", "role", "session", "source"]) {
		if (typeof entry[field] !== "string" || entry[field].trim() === "") return false;
	}
	if (typeof entry.initiatedBy !== "string") return false;
	if (typeof entry.grantedAt !== "string" || !Number.isFinite(Date.parse(entry.grantedAt))) return false;
	return true;
}

async function readConsentStore(info) {
	let text;
	try {
		text = await readFile(info.file, "utf8");
	} catch (error) {
		if (error !== null && typeof error === "object" && error.code === "ENOENT") return { ok: true, consents: [] };
		return { ok: false, corrupt: false, reason: `读取失败：${describeError(error)}` };
	}
	let parsed;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
	} catch {
		return { ok: false, corrupt: true, reason: "JSON 损坏" };
	}
	if (!isPlainObject(parsed) || parsed.schema !== REVIVE_CONSENTS_SCHEMA || !Array.isArray(parsed.consents)) {
		return { ok: false, corrupt: true, reason: "顶层结构或 schema 不合法" };
	}
	if (!parsed.consents.every(validConsentEntry)) return { ok: false, corrupt: true, reason: "consents 条目字段不合法" };
	return { ok: true, consents: parsed.consents };
}

/** True only when the store is valid and holds an exact team+role+session consent. */
export async function hasReviveConsent(team, role, session) {
	if (typeof team !== "string" || typeof role !== "string" || typeof session !== "string") return false;
	if (team.trim() === "" || role.trim() === "" || session.trim() === "") return false;
	const info = reviveConsentsFilePath();
	if (!info.ok) return false;
	const state = await readConsentStore(info);
	if (!state.ok) return false;
	return state.consents.some((entry) => entry.team === team && entry.role === role && entry.session === session);
}

/**
 * Atomically upsert ONE consent after a user explicitly confirmed revive with remember.
 * Missing store => new store. Corrupt/invalid existing store => rewritten from scratch with
 * this fresh consent (the old bytes were already ignored as unauthorized). Read I/O failures
 * and write failures return {ok:false} and leave the previous file untouched.
 * Returns {ok:true,file,entry,replacedInvalid} or {ok:false,file?,reason}.
 */
export async function saveReviveConsent(request) {
	const team = request?.team;
	const role = request?.role;
	const session = request?.session;
	const initiatedBy = request?.initiatedBy ?? "";
	const at = request?.at ?? Date.now();
	for (const [name, value] of [["team", team], ["role", role], ["session", session]]) {
		if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: `invalid ${name}` };
	}
	if (typeof initiatedBy !== "string") return { ok: false, reason: "invalid initiatedBy" };
	if (typeof at !== "number" || !Number.isFinite(at)) return { ok: false, reason: "invalid at" };
	const info = reviveConsentsFilePath();
	if (!info.ok) return { ok: false, reason: `无法定位 team-agency home（${info.reason}）` };
	const state = await readConsentStore(info);
	if (!state.ok && state.corrupt !== true) return { ok: false, file: info.file, reason: state.reason };
	const existing = state.ok ? state.consents : [];
	const entry = {
		team,
		role,
		session,
		grantedAt: new Date(at).toISOString(),
		source: REVIVE_CONSENTS_SOURCE,
		initiatedBy,
	};
	const consents = existing.filter((item) => !(item.team === team && item.role === role && item.session === session));
	consents.push(entry);
	const text = `${JSON.stringify({ schema: REVIVE_CONSENTS_SCHEMA, consents }, null, 2)}\n`;
	const tmp = `${info.file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
	let handle = null;
	try {
		await mkdir(info.dir, { recursive: true });
		handle = await open(tmp, "wx");
		await handle.writeFile(text, "utf8");
		await handle.sync();
		await handle.close();
		handle = null;
		let lastError = null;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			try {
				await rename(tmp, info.file);
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 25));
			}
		}
		if (lastError !== null) throw lastError;
		return { ok: true, file: info.file, entry, replacedInvalid: !state.ok };
	} catch (error) {
		try { await handle?.close(); } catch {}
		try { await unlink(tmp); } catch {}
		return { ok: false, file: info.file, reason: describeError(error) };
	}
}
