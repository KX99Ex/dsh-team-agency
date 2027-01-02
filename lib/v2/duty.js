// 0.10.2 Step 2c — role duty snapshot store + system-prompt section.
//
// Semantics (design §16, coordinator t-183):
//   - Duty text lives on the Role (roster data). It is purely guidance and never
//     participates in permission/topology checks (those stay live in routing).
//   - When set-role / claimVacantRole binds a session to a role, the plugin
//     snapshots the role's duty AT THAT MOMENT into
//     <team-agency home>/duty-snapshots-v2.json keyed by sessionId.
//   - Later clear-role / remove-role / duty edits do NOT touch the snapshot, so
//     the bound session's prompt stays stable (no cache miss). The next
//     set-role (even the same incumbent re-bound) re-snapshots; a new session
//     bound to the role gets the current duty.
//   - Injection uses the host's documented prompt extension point:
//     ctx.systemPrompt.section({ name, order, interpolate:false, text(context) })
//     evaluated per assembly; the provider reads the per-session snapshot via
//     context.agent.id / context.session.id. Empty duty -> empty text (no
//     visible section; a re-bind to an empty duty withdraws the old text).
//     DSH 0.4.0-rc.1 runs the `system-prompt-rebuild-in-place` patch, so a
//     snapshot change only rebuilds the prompt head of that session.
//   - The snapshot store is a new file (old files untouched). It fails closed
//     on corruption for writes; the prompt provider degrades to empty text so a
//     damaged snapshot file can never break unrelated agents' prompt assembly.

import path from "node:path";
import { atomicJson, readOptional, stateError, withFileLock } from "../state-io.js";
import { isStrictIsoTimestamp } from "./team-validate.js";

export const DUTY_SNAPSHOTS_FILENAME = "duty-snapshots-v2.json";
export const DUTY_SNAPSHOTS_SCHEMA = "dsh-team-agency/duty-snapshots-v2";
export const ROLE_DUTY_SECTION = "team-agency:role-duty";
export const ROLE_DUTY_SECTION_ORDER = 601; // right after TEAM_POLICY (600)

export function dutySnapshotsFilePath(home) {
	return path.join(home, DUTY_SNAPSHOTS_FILENAME);
}

function clone(value) {
	return structuredClone(value);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value !== "";
}

function isIso(value) {
	return isStrictIsoTimestamp(value);
}

function corrupt(message) {
	return stateError("duty-snapshots-corrupt", `duty-snapshots-v2 损坏：${message}`);
}

function emptyState() {
	return { schema: DUTY_SNAPSHOTS_SCHEMA, snapshots: [] };
}

const SNAPSHOT_KEYS = ["sessionId", "teamId", "teamName", "role", "duty", "boundAt"];

function validateSnapshot(record, where = "snapshot") {
	if (record === null || typeof record !== "object" || Array.isArray(record)) throw corrupt(`${where} 不是对象`);
	for (const key of Object.keys(record)) if (!SNAPSHOT_KEYS.includes(key)) throw corrupt(`${where} 含未知字段 ${key}`);
	for (const key of ["sessionId", "teamId", "teamName", "role"]) {
		if (!isNonEmptyString(record[key])) throw corrupt(`${where} ${key} 缺失或非法`);
	}
	if (typeof record.duty !== "string") throw corrupt(`${where} duty 必须是字符串`);
	if (!isIso(record.boundAt)) throw corrupt(`${where} boundAt 不是有效时间`);
	return record;
}

export function parseDutySnapshots(text) {
	if (typeof text !== "string") throw corrupt("内容不是字符串");
	// Only a MISSING file may be treated as an empty store (readState handles
	// that). An existing empty file is corruption, never silently "no snapshots".
	if (text === "") throw corrupt("文件为空（现存文件不允许当作空库；仅文件缺失才初始化为空）");
	if (!text.endsWith("\n")) throw corrupt("文件缺少末尾换行（可能被截断）");
	let doc;
	try {
		doc = JSON.parse(text);
	} catch (error) {
		throw corrupt(`JSON 解析失败：${error?.message ?? error}`);
	}
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw corrupt("不是对象");
	if (doc.schema !== DUTY_SNAPSHOTS_SCHEMA) throw corrupt(`schema 不匹配：${String(doc.schema)}`);
	if (!Array.isArray(doc.snapshots)) throw corrupt("缺少 snapshots 数组");
	const seen = new Set();
	for (let i = 0; i < doc.snapshots.length; i += 1) {
		const snap = validateSnapshot(doc.snapshots[i], `snapshots[${i}]`);
		if (seen.has(snap.sessionId)) throw corrupt(`sessionId 重复：${snap.sessionId}`);
		seen.add(snap.sessionId);
	}
	return { schema: DUTY_SNAPSHOTS_SCHEMA, snapshots: doc.snapshots.map(clone) };
}

function isoNow(now) {
	const value = typeof now === "function" ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
	return date.toISOString();
}

/** Prompt section text for one session snapshot; empty duty -> "" (no visible section). */
export function formatRoleDutyPrompt(snapshot) {
	if (snapshot === null || typeof snapshot !== "object") return "";
	const duty = typeof snapshot.duty === "string" ? snapshot.duty.trim() : "";
	if (duty === "") return "";
	return [
		"## 岗位职责（role duty · 绑定快照）",
		`你是团队 ${snapshot.teamName} 的角色 ${snapshot.role}（会话 ${snapshot.sessionId}）。`,
		"以下职责/汇报/工作约定是 coordinator 在你上任（set-role）时写入的快照，仅作指导，不参与权限判断；消息可达性、授权、拓扑与角色权限始终由插件按实时名册在路由层判定，不由你自行裁决。",
		"本段不会因之后编辑 duty、清岗或删除角色而改变；下一次 set-role 重新绑定才会重新快照。",
		"",
		duty,
		"",
	].join("\n");
}

export function createDutySnapshotStore(options = {}) {
	if (typeof options.dataFile !== "string" || !path.isAbsolute(options.dataFile)) throw stateError("store-unavailable", "createDutySnapshotStore 需要 dataFile 绝对路径");
	const dataFile = path.resolve(options.dataFile);
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	let cache = null;

	function readState() {
		const raw = readOptional(dataFile);
		if (raw === null) return emptyState();
		return parseDutySnapshots(raw);
	}

	function ensureCache() {
		if (cache === null) cache = readState();
		return cache;
	}

	/** Synchronous lookup for the prompt section provider (uses the in-memory cache). */
	function getSync(sessionId) {
		if (!isNonEmptyString(sessionId)) return null;
		const snap = ensureCache().snapshots.find((entry) => entry.sessionId === sessionId);
		return snap === undefined ? null : clone(snap);
	}

	function invalidate() {
		cache = null;
	}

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

	async function writeLocked(mutator) {
		return withRetryLock(async () => {
			const state = readState();
			const result = mutator(state);
			await atomicJson(dataFile, state);
			cache = clone(state);
			return result;
		});
	}

	/** Upsert a snapshot; returns the previous snapshot for that session (or null). */
	async function set(snapshot) {
		validateSnapshot(snapshot);
		return writeLocked((state) => {
			const index = state.snapshots.findIndex((entry) => entry.sessionId === snapshot.sessionId);
			const previous = index === -1 ? null : clone(state.snapshots[index]);
			if (index === -1) state.snapshots.push(clone(snapshot));
			else state.snapshots[index] = clone(snapshot);
			return previous;
		});
	}

	/** Restore the previous snapshot (null removes the session's snapshot). */
	async function restore(sessionId, previous) {
		if (!isNonEmptyString(sessionId)) throw stateError("invalid-args", "restore 需要 sessionId");
		return writeLocked((state) => {
			const index = state.snapshots.findIndex((entry) => entry.sessionId === sessionId);
			if (previous === null || previous === undefined) {
				if (index !== -1) state.snapshots.splice(index, 1);
			} else {
				validateSnapshot(previous);
				if (index === -1) state.snapshots.push(clone(previous));
				else state.snapshots[index] = clone(previous);
			}
		});
	}

	return {
		dataFile, getSync, set, restore, readState, invalidate,
		nowIso: () => isoNow(now),
	};
}

/**
 * Core hook `injectRoleDuty`: persist the binding snapshot; returns a rollback
 * closure so a failed roster write can restore the previous snapshot.
 */
export function createRoleDutyInjector({ store, now = () => Date.now() } = {}) {
	if (store === undefined || store === null || typeof store.set !== "function" || typeof store.restore !== "function") {
		throw stateError("store-unavailable", "createRoleDutyInjector 需要 duty snapshot store");
	}
	return async function injectRoleDuty({ sessionId, teamId, teamName, role, duty, boundAt }) {
		if (typeof duty !== "string") throw stateError("invalid-duty", "role duty 必须是字符串");
		const snapshot = {
			sessionId, teamId, teamName, role, duty,
			boundAt: typeof boundAt === "string" && boundAt !== "" ? boundAt : isoNow(now),
		};
		validateSnapshot(snapshot);
		const previous = await store.set(snapshot);
		return {
			snapshot: clone(snapshot),
			rollback: async () => { await store.restore(sessionId, previous); },
		};
	};
}

/**
 * Core-side binding helper: `bind` snapshots the duty (or throws
 * duty-inject-failed with zero roster write); `commit` writes the roster and, if
 * that write fails after the snapshot succeeded, rolls the snapshot back to its
 * previous value before rethrowing the roster write error.
 */
export function createRoleDutyBinder(injectRoleDuty) {
	if (typeof injectRoleDuty !== "function") return null;
	return {
		async bind({ team, role, sessionId, nowIso }) {
			let injection;
			try {
				injection = await injectRoleDuty({
					sessionId, teamId: team.id, teamName: team.name, role: role.role,
					duty: typeof role.duty === "string" ? role.duty : "", boundAt: nowIso,
				});
			} catch (error) {
				if (error?.code === "duty-inject-failed") throw error;
				throw stateError("duty-inject-failed", `岗位职责注入失败（角色 ${role.role}：${error?.message ?? error}）；零变更：角色绑定未写入、职责快照保持原样。`);
			}
			return injection ?? null;
		},
		async commit(writeState, state, injection, beforeWrite) {
			try {
				// Final fail-closed in-flight recheck AFTER the async snapshot write and
				// immediately before the roster write, in the same roster+team critical
				// section. If a task started while the snapshot was being written, the
				// roster must not change and the snapshot must be rolled back.
				if (typeof beforeWrite === "function") await beforeWrite();
				await writeState(state);
			} catch (error) {
				if (injection !== null && typeof injection.rollback === "function") {
					try {
						await injection.rollback();
					} catch (rollbackError) {
						throw stateError(error?.code ?? "store-error", `${error?.message ?? error}（同时职责快照回滚失败：${rollbackError?.message ?? rollbackError}）`);
					}
				}
				throw error;
			}
		},
	};
}
