// 0.10.2 — new authorization namespace for v2 phone (out-of-team direct messages).
//
// The new phone/direct-message authorization store starts empty and is kept in a
// NEW file/namespace. Legacy pairs / trustedSenders / rememberTargets / blocks /
// blockedSenders live in the old policy document and are never read by this API.
//
// Grant shapes stored in `{ schema: 2, grants: [...] }`:
//   { kind: "sender", sender, recipient, createdAt }
//       "始终允许" chosen by `recipient`: this sender may keep messaging recipient.
//   { kind: "pair", a, b, createdAt }
//       "配对" chosen by either side: both directions are allowed without asking.
// One-off "允许" is never persisted. "拒绝" never persists anything (there is no
// block option in v2).

import { mkdirSync } from "node:fs";
import path from "node:path";
import { atomicJson, readOptional, stateError, withFileLock } from "../state-io.js";

export const AUTH_V2_FILENAME = "auth-v2.json";
export const AUTH_V2_SCHEMA = 2;
export const LEGACY_AUTH_FIELDS = Object.freeze(["pairs", "trustedSenders", "rememberTargets", "blocks", "blockedSenders"]);

/** New-file path interface (old policy.json auth fields are never consulted). */
export function authV2FilePath(teamAgencyHome) {
	if (typeof teamAgencyHome !== "string" || teamAgencyHome.trim() === "") {
		throw Object.assign(new Error("teamAgencyHome 必须是目录路径字符串"), { code: "invalid-args" });
	}
	return path.join(teamAgencyHome, AUTH_V2_FILENAME);
}

/** Empty new authorization document; no legacy grants are imported. */
export function createEmptyAuthV2() {
	return { schema: AUTH_V2_SCHEMA, grants: [] };
}

function isNonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "";
}

function pairKey(a, b) {
	return a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function normalizeGrant(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw stateError("auth-v2-corrupt", "auth-v2 含有损坏的 grant 记录");
	const kind = raw.kind;
	if (kind === "sender") {
		if (!isNonEmptyString(raw.sender) || !isNonEmptyString(raw.recipient)) throw stateError("auth-v2-corrupt", "auth-v2 sender grant 缺少 sender/recipient");
		return { kind: "sender", sender: raw.sender, recipient: raw.recipient, ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}) };
	}
	if (kind === "pair") {
		if (!isNonEmptyString(raw.a) || !isNonEmptyString(raw.b)) throw stateError("auth-v2-corrupt", "auth-v2 pair grant 缺少 a/b");
		const [first, second] = raw.a <= raw.b ? [raw.a, raw.b] : [raw.b, raw.a];
		return { kind: "pair", a: first, b: second, ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}) };
	}
	throw stateError("auth-v2-corrupt", `auth-v2 含未知 grant kind：${String(kind)}`);
}

function assertAuthShape(doc) {
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw stateError("auth-v2-corrupt", "auth-v2 不是对象");
	if (doc.schema !== AUTH_V2_SCHEMA) throw stateError("auth-v2-corrupt", `auth-v2 schema 不匹配：${String(doc.schema)}`);
	if (!Array.isArray(doc.grants)) throw stateError("auth-v2-corrupt", "auth-v2 缺少 grants 数组");
	const grants = doc.grants.map((grant) => normalizeGrant(grant));
	return { schema: AUTH_V2_SCHEMA, grants };
}

function clone(value) {
	return structuredClone(value);
}

/** Pure grant check: true when pair(sender, recipient) or sender grant(sender→recipient) exists. */
export function isAuthorizedByGrants(state, sender, recipient) {
	if (state === null || typeof state !== "object" || !Array.isArray(state.grants)) return { allowed: false, via: null };
	if (!isNonEmptyString(sender) || !isNonEmptyString(recipient) || sender === recipient) return { allowed: false, via: null };
	for (const grant of state.grants) {
		if (grant?.kind === "pair") {
			if (pairKey(grant.a, grant.b) === pairKey(sender, recipient)) return { allowed: true, via: "pair" };
		} else if (grant?.kind === "sender") {
			if (grant.sender === sender && grant.recipient === recipient) return { allowed: true, via: "sender" };
		}
	}
	return { allowed: false, via: null };
}

/**
 * File-backed new authorization store. All writes are serialized by a short
 * roster-style file lock and committed with atomicJson; corrupt files fail
 * closed (throw auth-v2-corrupt) and are never overwritten or silently reset.
 */
export function createAuthV2Store(options = {}) {
	if (typeof options.dataFile !== "string" || !path.isAbsolute(options.dataFile)) throw stateError("store-unavailable", "createAuthV2Store 需要 dataFile 绝对路径");
	const dataFile = path.resolve(options.dataFile);
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	async function withRetryLock(work) {
		const deadline = Date.now() + lockTimeoutMs;
		for (;;) {
			try {
				return await withFileLock(dataFile, work);
			} catch (error) {
				if (error?.code !== "busy" || Date.now() >= deadline) throw error;
				await sleep(5);
			}
		}
	}

	function readState() {
		const raw = readOptional(dataFile);
		if (raw === null) return createEmptyAuthV2();
		let doc;
		try {
			doc = JSON.parse(raw);
		} catch (error) {
			throw stateError("auth-v2-corrupt", `auth-v2 JSON 损坏：${error?.message ?? error}`);
		}
		return assertAuthShape(doc);
	}

	async function writeState(doc) {
		mkdirSync(path.dirname(dataFile), { recursive: true });
		await atomicJson(dataFile, doc);
	}

	async function getState() {
		return clone(readState());
	}

	async function checkAuthorization(sender, recipient) {
		return isAuthorizedByGrants(readState(), sender, recipient);
	}

	async function addSenderGrant(sender, recipient) {
		if (!isNonEmptyString(sender) || !isNonEmptyString(recipient) || sender === recipient) throw stateError("invalid-args", "sender/recipient 必须是非空字符串且不能相同");
		return withRetryLock(async () => {
			const state = readState();
			if (state.grants.some((grant) => grant.kind === "sender" && grant.sender === sender && grant.recipient === recipient)) return { state: clone(state), added: false };
			state.grants.push({ kind: "sender", sender, recipient, createdAt: new Date(now()).toISOString() });
			await writeState(state);
			return { state: clone(state), added: true };
		});
	}

	async function addPair(a, b) {
		if (!isNonEmptyString(a) || !isNonEmptyString(b) || a === b) throw stateError("invalid-args", "pair 的两个会话 id 必须是非空字符串且不能相同");
		return withRetryLock(async () => {
			const state = readState();
			const key = pairKey(a, b);
			if (state.grants.some((grant) => grant.kind === "pair" && pairKey(grant.a, grant.b) === key)) return { state: clone(state), added: false };
			const [first, second] = a <= b ? [a, b] : [b, a];
			state.grants.push({ kind: "pair", a: first, b: second, createdAt: new Date(now()).toISOString() });
			await writeState(state);
			return { state: clone(state), added: true };
		});
	}

	return { dataFile, getState, checkAuthorization, addSenderGrant, addPair };
}
