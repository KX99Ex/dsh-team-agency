// 0.10.2 Step 2b — append-only v2 team task ledger.
//
// Storage is a NEW file inside teamRoot: `tasks-v2.jsonl` (one compact JSON
// event per line, UTF-8, LF). Legacy `tasks.md` is never read/written/deleted.
// Every line is JSON.stringify(event): newlines, quotes, separator lookalikes
// and pseudo event lines inside brief/result are deterministically escaped and
// can never become real events. Writes are serialized by a per-team lock file
// (`tasks-v2.jsonl.lock`) and appended with a single write + fsync.
//
// Event sequence is strict: seq = 1,2,3,... (event high-water); task ids are
// fresh `t-1`, `t-2`, ... assigned only on `start` (no reuse, no legacy t
// numbers). Parsing validates every line/field/transition and fails closed with
// code `tasks-v2-corrupt` on any gap, unknown type, malformed field, duplicate
// start, terminal replay, or same-role double-open task.
//
// Task record shape (derived from events):
//   { team, taskId, assigneeRole, assigneeSessionId, startedAt,
//     lastActiveAt,   // startedAt initially; refreshed ONLY by assignee's own send (activity event)
//     status: "open"|"done"|"abandoned", brief, result?, doneAt?,
//     abandonedAt?, abandonedBy?, abandonReason?, abandonEvidence?,
//     deliveries: [{ purpose, at, outcome, mode?, reason?, detail? }] }

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readOptional, stateError, withFileLock } from "../state-io.js";
import { isStrictIsoTimestamp } from "./team-validate.js";

export const TASKS_V2_FILENAME = "tasks-v2.jsonl";
export const TASKS_V2_SCHEMA = "dsh-team-agency/tasks-v2";
export const TASK_TYPES = Object.freeze(["start", "delivery", "done", "abandon", "activity"]);

const TASK_ID_RE = /^t-([1-9][0-9]*)$/u;
const TASK_ID_MAX = 1_000_000;

export function tasksV2FilePath(teamRoot) {
	if (typeof teamRoot !== "string" || teamRoot.trim() === "") throw stateError("invalid-team-root", "teamRoot 必须是目录路径字符串");
	return path.join(teamRoot, TASKS_V2_FILENAME);
}

export function emptyTaskState() {
	return { schema: TASKS_V2_SCHEMA, tasks: [], events: [], nextTaskNumber: 1 };
}

function corrupt(message) {
	return stateError("tasks-v2-corrupt", `tasks-v2 损坏：${message}`);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value !== "";
}

function isIso(value) {
	return isStrictIsoTimestamp(value);
}

function assertExactKeys(obj, allowed, where) {
	const keys = Object.keys(obj);
	for (const key of keys) if (!allowed.includes(key)) throw corrupt(`${where} 含未知字段 ${key}`);
}

function clone(value) {
	return structuredClone(value);
}

function applyEvent(state, event) {
	if (event === null || typeof event !== "object" || Array.isArray(event)) throw corrupt("事件不是对象");
	const expectedSeq = state.events.length + 1;
	if (!Number.isInteger(event.seq) || event.seq !== expectedSeq) throw corrupt(`事件 seq 必须是 ${expectedSeq}（实际 ${String(event.seq)}）`);
	if (!isNonEmptyString(event.type) || !TASK_TYPES.includes(event.type)) throw corrupt(`未知事件类型：${String(event.type)}`);
	const where = `seq ${event.seq}（${event.type}）`;
	if (event.type === "start") {
		assertExactKeys(event, ["seq", "type", "taskId", "teamId", "team", "assigneeRole", "assigneeSessionId", "startedAt", "brief"], where);
		if (!isNonEmptyString(event.taskId) || !TASK_ID_RE.test(event.taskId)) throw corrupt(`${where} taskId 非法`);
		const number = Number(TASK_ID_RE.exec(event.taskId)[1]);
		if (!Number.isSafeInteger(number) || number > TASK_ID_MAX) throw corrupt(`${where} taskId 超出范围`);
		if (number !== state.nextTaskNumber) throw corrupt(`${where} taskId 必须是 t-${state.nextTaskNumber}（新编号从 1 起连续，不复用旧号）`);
		if (state.tasks.some((task) => task.taskId === event.taskId)) throw corrupt(`${where} taskId 重复：${event.taskId}`);
		for (const [key, value] of [["teamId", event.teamId], ["team", event.team], ["assigneeRole", event.assigneeRole], ["assigneeSessionId", event.assigneeSessionId]]) {
			if (!isNonEmptyString(value)) throw corrupt(`${where} ${key} 缺失或非法`);
		}
		if (!isIso(event.startedAt)) throw corrupt(`${where} startedAt 不是有效时间`);
		if (typeof event.brief !== "string" || event.brief.trim() === "") throw corrupt(`${where} brief 必须是非空字符串`);
		if (state.tasks.some((task) => task.teamId === event.teamId && task.assigneeRole === event.assigneeRole && task.status === "open")) {
			throw corrupt(`${where} 同一团队同一角色同时存在多条 open 任务：${event.teamId}/${event.assigneeRole}`);
		}
		const task = {
			teamId: event.teamId, team: event.team, taskId: event.taskId, assigneeRole: event.assigneeRole, assigneeSessionId: event.assigneeSessionId,
			startedAt: event.startedAt, lastActiveAt: event.startedAt, status: "open", brief: event.brief, deliveries: [],
		};
		state.tasks.push(task);
		state.nextTaskNumber = number + 1;
		state.events.push(clone(event));
		return task;
	}
	if (event.type === "delivery") {
		assertExactKeys(event, ["seq", "type", "taskId", "teamId", "purpose", "at", "outcome", "mode", "reason", "detail"], where);
		const task = state.tasks.find((entry) => entry.taskId === event.taskId);
		if (task === undefined) throw corrupt(`${where} 引用未知任务 ${String(event.taskId)}`);
		if (!isNonEmptyString(event.teamId) || event.teamId !== task.teamId) throw corrupt(`${where} teamId 必须等于任务所属 teamId`);
		if (!["assign", "done-notify"].includes(event.purpose)) throw corrupt(`${where} purpose 非法：${String(event.purpose)}`);
		if (!isIso(event.at)) throw corrupt(`${where} at 不是有效时间`);
		if (!["delivered", "refused"].includes(event.outcome)) throw corrupt(`${where} outcome 非法：${String(event.outcome)}`);
		if (event.outcome === "delivered" && event.mode !== undefined && !["steer", "followup"].includes(event.mode)) throw corrupt(`${where} mode 非法`);
		if (event.outcome === "refused" && !isNonEmptyString(event.reason)) throw corrupt(`${where} refused 缺少 reason`);
		for (const key of ["mode", "reason", "detail"]) if (event[key] !== undefined && typeof event[key] !== "string") throw corrupt(`${where} ${key} 不是字符串`);
		task.deliveries.push({
			purpose: event.purpose, at: event.at, outcome: event.outcome,
			...(event.mode === undefined ? {} : { mode: event.mode }),
			...(event.reason === undefined ? {} : { reason: event.reason }),
			...(event.detail === undefined ? {} : { detail: event.detail }),
		});
		state.events.push(clone(event));
		return task;
	}
	if (event.type === "activity") {
		assertExactKeys(event, ["seq", "type", "taskId", "teamId", "sessionId", "at"], where);
		const task = state.tasks.find((entry) => entry.taskId === event.taskId);
		if (task === undefined) throw corrupt(`${where} 引用未知任务 ${String(event.taskId)}`);
		if (!isNonEmptyString(event.teamId) || event.teamId !== task.teamId) throw corrupt(`${where} teamId 必须等于任务所属 teamId`);
		if (!isNonEmptyString(event.sessionId) || event.sessionId !== task.assigneeSessionId) throw corrupt(`${where} sessionId 必须等于任务绑定现任 ${task.assigneeSessionId}`);
		if (task.status !== "open") throw corrupt(`${where} 任务 ${task.taskId} 已处于终态 ${task.status}，不能再记录 activity`);
		if (!isIso(event.at)) throw corrupt(`${where} at 不是有效时间`);
		// Activity only refreshes the watchdog clock; it does not change task status.
		task.lastActiveAt = event.at;
		state.events.push(clone(event));
		return task;
	}
	if (event.type === "done") {
		assertExactKeys(event, ["seq", "type", "taskId", "teamId", "sessionId", "at", "result"], where);
		const task = state.tasks.find((entry) => entry.taskId === event.taskId);
		if (task === undefined) throw corrupt(`${where} 引用未知任务 ${String(event.taskId)}`);
		if (!isNonEmptyString(event.teamId) || event.teamId !== task.teamId) throw corrupt(`${where} teamId 必须等于任务所属 teamId`);
		if (task.status !== "open") throw corrupt(`${where} 任务 ${task.taskId} 已处于终态 ${task.status}（只允许一个终态事件）`);
		if (!isNonEmptyString(event.sessionId) || event.sessionId !== task.assigneeSessionId) throw corrupt(`${where} sessionId 必须等于任务绑定现任 ${task.assigneeSessionId}`);
		if (!isNonEmptyString(event.result)) throw corrupt(`${where} result 必须是非空字符串`);
		if (!isIso(event.at)) throw corrupt(`${where} at 不是有效时间`);
		task.status = "done";
		task.doneAt = event.at;
		task.result = event.result;
		state.events.push(clone(event));
		return task;
	}
	if (event.type === "abandon") {
		assertExactKeys(event, ["seq", "type", "taskId", "teamId", "by", "at", "reason", "evidence"], where);
		const task = state.tasks.find((entry) => entry.taskId === event.taskId);
		if (task === undefined) throw corrupt(`${where} 引用未知任务 ${String(event.taskId)}`);
		if (!isNonEmptyString(event.teamId) || event.teamId !== task.teamId) throw corrupt(`${where} teamId 必须等于任务所属 teamId`);
		if (task.status !== "open") throw corrupt(`${where} 任务 ${task.taskId} 已处于终态 ${task.status}（只允许一个终态事件）`);
		if (!isNonEmptyString(event.by)) throw corrupt(`${where} by 缺失`);
		if (!isIso(event.at)) throw corrupt(`${where} at 不是有效时间`);
		if (!isNonEmptyString(event.reason)) throw corrupt(`${where} reason 缺失`);
		if (event.evidence !== undefined && typeof event.evidence !== "string") throw corrupt(`${where} evidence 不是字符串`);
		task.status = "abandoned";
		task.abandonedAt = event.at;
		task.abandonedBy = event.by;
		task.abandonReason = event.reason;
		if (event.evidence !== undefined) task.abandonEvidence = event.evidence;
		state.events.push(clone(event));
		return task;
	}
	throw corrupt(`${where} 未处理的事件类型`);
}

/** Strict parser: returns derived state or throws tasks-v2-corrupt. */
export function parseTaskEvents(text) {
	const state = emptyTaskState();
	if (typeof text !== "string") throw corrupt("内容不是字符串");
	if (text === "") return state;
	if (!text.endsWith("\n")) throw corrupt("文件缺少末尾换行（可能被截断）");
	const lines = text.slice(0, -1).split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (line === "") throw corrupt(`第 ${i + 1} 行为空行`);
		let event;
		try {
			event = JSON.parse(line);
		} catch (error) {
			throw corrupt(`第 ${i + 1} 行 JSON 解析失败：${error?.message ?? error}`);
		}
		applyEvent(state, event);
	}
	return state;
}

// Atomic append (same contract as handoff-store): build the complete next log
// (old content + one event line) in a temp file, verify the full byte count of
// write(), fsync, close, then atomically rename over the log. A short/partial
// write or fsync/close/rename error leaves the original log byte-identical
// (never a half-appended activity/done line that would corrupt the ledger);
// only the temp file is removed. IO hooks are injectable for failure tests.
function appendLineSync(file, event, io = {}) {
	const write = typeof io.write === "function" ? io.write : writeSync;
	const fsync = typeof io.fsync === "function" ? io.fsync : fsyncSync;
	const close = typeof io.close === "function" ? io.close : closeSync;
	const rename = typeof io.rename === "function" ? io.rename : renameSync;
	const line = `${JSON.stringify(event)}\n`;
	const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
	const buf = Buffer.from(existing + line, "utf8");
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			const written = write(fd, buf, 0, buf.length);
			if (written !== buf.length) {
				throw stateError("short-write", `tasks-v2 日志写入不完整：期望 ${buf.length} 字节，实际 ${String(written)} 字节（short write）；拒绝提交`);
			}
			fsync(fd);
		} finally {
			close(fd);
		}
		rename(tmp, file);
	} catch (error) {
		try { unlinkSync(tmp); } catch { /* best effort: temp file only */ }
		throw error;
	}
}

function isoNow(now) {
	const value = typeof now === "function" ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
	return date.toISOString();
}

export function createTaskStore(options = {}) {
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const logIo = {
		write: typeof options.writeSync === "function" ? options.writeSync : writeSync,
		fsync: typeof options.fsyncSync === "function" ? options.fsyncSync : fsyncSync,
		close: typeof options.closeSync === "function" ? options.closeSync : closeSync,
		rename: typeof options.renameSync === "function" ? options.renameSync : renameSync,
	};
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	function fileFor(teamRoot) {
		return tasksV2FilePath(teamRoot);
	}

	function readState(teamRoot) {
		const file = fileFor(teamRoot);
		const raw = readOptional(file);
		if (raw === null) return emptyTaskState();
		return parseTaskEvents(raw);
	}

	async function withTeamTasksLock(teamRoot, work) {
		const file = fileFor(teamRoot);
		mkdirSync(teamRoot, { recursive: true });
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

	/** Locked read-modify-append transaction; mutator must be synchronous and use ctx.emit(). */
	async function update(teamRoot, mutator) {
		const file = fileFor(teamRoot);
		return withTeamTasksLock(teamRoot, async () => {
			const state = readState(teamRoot);
			const ctx = {
				state,
				nowIso: () => isoNow(now),
				emit(fields) {
					const event = { seq: ctx.state.events.length + 1, ...fields };
					const next = clone(ctx.state);
					applyEvent(next, event);
					appendLineSync(file, event, logIo);
					ctx.state.schema = next.schema;
					ctx.state.tasks = next.tasks;
					ctx.state.events = next.events;
					ctx.state.nextTaskNumber = next.nextTaskNumber;
					return event;
				},
			};
			return mutator(ctx);
		});
	}

	async function withLockedState(teamRoot, work) {
		return withTeamTasksLock(teamRoot, async () => work(readState(teamRoot)));
	}

	function listOpen(team) {
		const state = readState(team.teamRoot);
		return state.tasks.filter((task) => task.teamId === team.id && task.team === team.name && task.status === "open");
	}

	/**
	 * Record the assignee's own in-team send as an activity event on each open
	 * task bound to that session in the given team. Activity is append-only
	 * (strict parser validates task/teamId/sessionId/open/ISO) and persists
	 * lastActiveAt across restarts.
	 */
	async function recordAssigneeActivity({ teamRoot, teamId, teamName, senderSessionId }) {
		let ids = [];
		await update(teamRoot, (ctx) => {
			const matching = ctx.state.tasks.filter((task) => task.teamId === teamId && task.team === teamName && task.status === "open" && task.assigneeSessionId === senderSessionId);
			for (const task of matching) {
				ctx.emit({ type: "activity", taskId: task.taskId, teamId, sessionId: senderSessionId, at: ctx.nowIso() });
				ids.push(task.taskId);
			}
			return ids;
		});
		return ids;
	}

	/**
	 * inFlightTasks hook for team-core: true when an open task exists for the
	 * filtered team (and role, when filter.role is present). Corrupt ledger/read
	 * errors throw (core turns them into in-flight-check-failed, fail-closed).
	 */
	async function hasInFlight(filter, core) {
		if (filter === null || typeof filter !== "object") return false;
		let team = null;
		if (typeof filter.teamId === "string" && filter.teamId !== "" && typeof core?.getTeam === "function") {
			team = await core.getTeam(filter.teamId);
		} else if (typeof filter.teamName === "string" && filter.teamName !== "" && typeof core?.listTeams === "function") {
			const teams = await core.listTeams();
			team = teams.find((entry) => entry.name === filter.teamName) ?? null;
		} else if (typeof filter.teamName === "string" && filter.teamName !== "" && typeof core?.getTeam === "function" && typeof filter.teamId !== "string") {
			team = null;
		}
		if (team === null || team === undefined) return false;
		const state = readState(team.teamRoot);
		const open = state.tasks.filter((task) => task.teamId === team.id && task.status === "open");
		if (typeof filter.role === "string" && filter.role !== "") return open.some((task) => task.assigneeRole === filter.role);
		return open.length > 0;
	}

	return { fileFor, readState, withTeamTasksLock, withLockedState, update, listOpen, hasInFlight, recordAssigneeActivity, nowIso: () => isoNow(now) };
}
