// 0.10.2 Step 3a — coordinator temporary member mute (block-member/unblock-member).
//
// Storage: NEW file <teamRoot>/blocks-v2.json (old policy blocks are never read).
//   { schema: "dsh-team-agency/blocks-v2", blocks: [
//       { teamId, role, blockedAt, blockedUntil, by, reason } ] }
// One active entry per (teamId, role); repeating block updates blockedUntil.
// Expiry is purely by time: entries with blockedUntil <= now are ignored on
// read and pruned on the next write. Strict parsing fails closed with
// `blocks-v2-corrupt`. Entries are always filtered by teamId so a same-name /
// same-teamRoot recreated team cannot inherit old mutes.
//
// Effect (enforced in send routing): the blocked role's current incumbent cannot
// send in-team messages (single/multi/broadcast) — refused `member-blocked`,
// nothing is woken or delivered. task.done / handoff.submit / roster writes are
// NOT affected. Duration is chosen by the coordinator (default 30 minutes, max
// 1440 minutes).

import path from "node:path";
import { atomicJson, readOptional, stateError, withFileLock } from "../state-io.js";
import { isStrictIsoTimestamp } from "./team-validate.js";

export const BLOCKS_V2_FILENAME = "blocks-v2.json";
export const BLOCKS_V2_SCHEMA = "dsh-team-agency/blocks-v2";
export const DEFAULT_BLOCK_MINUTES = 30;
export const MAX_BLOCK_MINUTES = 1440;
const ENTRY_KEYS = ["teamId", "role", "blockedAt", "blockedUntil", "by", "reason"];

export function blocksV2FilePath(teamRoot) {
	return path.join(teamRoot, BLOCKS_V2_FILENAME);
}

export function emptyBlockState() {
	return { schema: BLOCKS_V2_SCHEMA, blocks: [] };
}

function corrupt(message) {
	return stateError("blocks-v2-corrupt", `blocks-v2 损坏：${message}`);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value !== "";
}

function isIso(value) {
	return isStrictIsoTimestamp(value);
}

function clone(value) {
	return structuredClone(value);
}

function validateEntry(entry, where) {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw corrupt(`${where} 不是对象`);
	for (const key of Object.keys(entry)) if (!ENTRY_KEYS.includes(key)) throw corrupt(`${where} 含未知字段 ${key}`);
	for (const key of ["teamId", "role", "by", "reason"]) {
		if (typeof entry[key] !== "string") throw corrupt(`${where} ${key} 必须是字符串`);
	}
	for (const key of ["teamId", "role", "by"]) {
		if (!isNonEmptyString(entry[key])) throw corrupt(`${where} ${key} 缺失或非法`);
	}
	if (!isIso(entry.blockedAt) || !isIso(entry.blockedUntil)) throw corrupt(`${where} blockedAt/blockedUntil 不是有效时间`);
	if (Date.parse(entry.blockedUntil) <= Date.parse(entry.blockedAt)) throw corrupt(`${where} blockedUntil 必须晚于 blockedAt`);
	return entry;
}

export function parseBlockState(text) {
	if (typeof text !== "string") throw corrupt("内容不是字符串");
	if (text === "") throw corrupt("文件为空（现存文件不允许当作空库；仅文件缺失才初始化为空）");
	if (!text.endsWith("\n")) throw corrupt("文件缺少末尾换行（可能被截断）");
	let doc;
	try {
		doc = JSON.parse(text);
	} catch (error) {
		throw corrupt(`JSON 解析失败：${error?.message ?? error}`);
	}
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw corrupt("不是对象");
	for (const key of Object.keys(doc)) {
		if (key !== "schema" && key !== "blocks") throw corrupt(`含未知顶层字段 ${key}`);
	}
	if (doc.schema !== BLOCKS_V2_SCHEMA) throw corrupt(`schema 不匹配：${String(doc.schema)}`);
	if (!Array.isArray(doc.blocks)) throw corrupt("缺少 blocks 数组");
	const seen = new Set();
	const blocks = [];
	for (let i = 0; i < doc.blocks.length; i += 1) {
		const entry = validateEntry(doc.blocks[i], `blocks[${i}]`);
		const key = `${entry.teamId}\u0000${entry.role}`;
		if (seen.has(key)) throw corrupt(`同一 (teamId, role) 重复：${entry.teamId}/${entry.role}`);
		seen.add(key);
		blocks.push(clone(entry));
	}
	return { schema: BLOCKS_V2_SCHEMA, blocks };
}

function isoNow(now) {
	const value = typeof now === "function" ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
	return date.toISOString();
}

export function createBlockStore(options = {}) {
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	function readState(teamRoot) {
		const raw = readOptional(blocksV2FilePath(teamRoot));
		if (raw === null) return emptyBlockState();
		return parseBlockState(raw);
	}

	async function withRetryLock(teamRoot, work) {
		const file = blocksV2FilePath(teamRoot);
		const deadline = Date.now() + lockTimeoutMs;
		for (;;) {
			try {
				return await withFileLock(file, work);
			} catch (error) {
				if (error?.code !== "busy" || Date.now() >= deadline) throw error;
				await sleep(5);
			}
		}
	}

	function nowMs() {
		const value = typeof now === "function" ? now() : now;
		const date = value instanceof Date ? value : new Date(value ?? Date.now());
		if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
		return date.getTime();
	}

	function activeEntries(state, teamId, atMs) {
		return state.blocks.filter((entry) => entry.teamId === teamId && Date.parse(entry.blockedUntil) > atMs);
	}

	/** Synchronous active entries for a team (strict parse; missing file = empty). */
	function listActive(teamRoot, teamId) {
		return activeEntries(readState(teamRoot), teamId, nowMs()).map(clone);
	}

	function isBlocked(teamRoot, teamId, role) {
		const atMs = nowMs();
		const found = readState(teamRoot).blocks.find((entry) => entry.teamId === teamId && entry.role === role && Date.parse(entry.blockedUntil) > atMs);
		return found === undefined ? null : clone(found);
	}

	function cleanExpired(state, atMs) {
		state.blocks = state.blocks.filter((entry) => Date.parse(entry.blockedUntil) > atMs);
	}

	/** Upsert one active block for (teamId, role); repeating updates until/blockedAt. */
	async function block({ teamRoot, teamId, role, durationMinutes = DEFAULT_BLOCK_MINUTES, by, reason = "" }) {
		if (!isNonEmptyString(teamId) || !isNonEmptyString(role) || !isNonEmptyString(by)) throw stateError("invalid-args", "block 需要 teamId、role、by");
		if (typeof durationMinutes !== "number" || !Number.isFinite(durationMinutes) || durationMinutes <= 0 || durationMinutes > MAX_BLOCK_MINUTES) {
			throw stateError("invalid-args", `durationMinutes 必须是 (0, ${MAX_BLOCK_MINUTES}] 的有限数字`);
		}
		if (typeof reason !== "string") throw stateError("invalid-args", "reason 必须是字符串");
		const at = nowMs();
		// Normalize to millisecond precision and never round a positive duration
		// down to zero (1e-6 minutes would otherwise produce until == blockedAt and
		// make a valid input look corrupt). Invalid/non-finite/out-of-range values
		// are rejected above.
		const durationMs = Math.max(1, Math.round(durationMinutes * 60_000));
		const entry = {
			teamId, role,
			blockedAt: new Date(at).toISOString(),
			blockedUntil: new Date(at + durationMs).toISOString(),
			by, reason,
		};
		validateEntry(entry, "new block");
		return withRetryLock(teamRoot, async () => {
			const state = readState(teamRoot);
			cleanExpired(state, at);
			state.blocks = state.blocks.filter((existing) => !(existing.teamId === teamId && existing.role === role));
			state.blocks.push(clone(entry));
			await atomicJson(blocksV2FilePath(teamRoot), state);
			return clone(entry);
		});
	}

	/** Remove the stored entry for (teamId, role); returns whether an entry existed and if it was still active. */
	async function unblock({ teamRoot, teamId, role }) {
		if (!isNonEmptyString(teamId) || !isNonEmptyString(role)) throw stateError("invalid-args", "unblock 需要 teamId、role");
		const at = nowMs();
		return withRetryLock(teamRoot, async () => {
			const state = readState(teamRoot);
			const index = state.blocks.findIndex((entry) => entry.teamId === teamId && entry.role === role);
			if (index === -1) return { removed: false, wasActive: false, entry: null };
			const entry = clone(state.blocks[index]);
			const wasActive = Date.parse(entry.blockedUntil) > at;
			state.blocks.splice(index, 1);
			cleanExpired(state, at);
			await atomicJson(blocksV2FilePath(teamRoot), state);
			return { removed: true, wasActive, entry };
		});
	}

	return { listActive, isBlocked, block, unblock, readState, nowMs, nowIso: () => isoNow(now) };
}
