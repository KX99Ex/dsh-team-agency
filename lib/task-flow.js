// ---------------------------------------------------------------------------
// 显式任务流（t-84 F4）
//
// `team_agency_send` 的 `task` 对象是**显式**台账入口：
//   assign（协调者）→ claim / block / done（被指派者）→ notify（显式补发）；
//   finish = 被指派者明确同时 claim + done（两条相邻写入共用 opId/key）。
// 普通 send（不带 task）不进入本模块，零台账/零 journal 副作用。
//
// 持久化：profile 内 `team-agency/task-journal/<sha256(team+物理台账路径)>.json`，
// 与团队黑板分区；受管授权只认 journal 里已提交的 assign（手写行/标记不能授权）。
// 台账行仍在 tasks.md 第六列以 `[agency:v1 op=... opId=... assignee=... taskRef=...]`
// 开头，旧解析器照旧按第六列前的 kind/task 解析。
// ---------------------------------------------------------------------------

import { appendFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { COORDINATOR_ROLE, describeError } from "./shared.js";
import { TASK_ID_RE, blackboardPaths, tasksRow } from "./ledger.js";
import { canonicalLedgerPath, formatLedgerIssues, readLedgerSnapshot, withLedgerLock } from "./ledger-io.js";
import { resolveAddress } from "./addressing.js";
import { acquireResidentSendLock, applyTrustChanges, authoritativePolicyView, isResidentSessionId, revalidatePreparedDelivery, settleFirstContactAfterDelivery } from "./messaging.js";

export const TASK_OPS = new Set(["assign", "claim", "done", "block", "finish", "notify"]);
export const TASK_MARKER_PREFIX = "[agency:v1 ";
const SUMMARY_LIMIT = 200;

function errorCode(error) {
	return error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : undefined;
}
function hashText(text) {
	return createHash("sha256").update(String(text), "utf8").digest("hex");
}
function roleHolderOf(team, roleName) {
	const role = Array.isArray(team?.roles) ? team.roles.find((entry) => entry.role === roleName) : undefined;
	return role === undefined || role.current === null || role.current === undefined ? null : role.current;
}
function memberRoleOf(team, sessionId) {
	const role = Array.isArray(team?.roles) ? team.roles.find((entry) => entry.current === sessionId) : undefined;
	return role === undefined ? null : role.role;
}
function safeSummary(summary) {
	if (typeof summary !== "string") return "";
	return summary.replace(/[\r\n|]+/gu, " ").replace(/[\u0000-\u001F\u007F]/gu, " ").trim();
}
function safeField(value) {
	return String(value ?? "").replace(/[\s|]+/gu, "_");
}
function markerBody(op, opId, assignee, taskId, summary) {
	const cleanSummary = safeSummary(summary);
	return `[agency:v1 op=${op} opId=${opId} assignee=${safeField(assignee)} taskRef=${safeField(taskId)}]${cleanSummary === "" ? "" : ` ${cleanSummary}`}`;
}

/** Normalize the caller-supplied `task` object (closed fields; no unknown keys). */
export function normalizeTask(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { error: "task 必须是对象：{ op, team, id?, key?, summary? }（首版单目标、单承担人）。" };
	}
	const allowed = new Set(["op", "team", "id", "key", "summary"]);
	const unknown = Object.keys(raw).filter((key) => !allowed.has(key));
	if (unknown.length > 0) return { error: `task 含未定义字段 ${unknown.join("、")}——闭集只有 op / team / id / key / summary。` };
	const op = typeof raw.op === "string" ? raw.op.trim() : "";
	if (!TASK_OPS.has(op)) return { error: `task.op 必须是闭集 assign / claim / done / block / finish / notify 之一（收到「${String(raw.op ?? "")}」）。` };
	const team = typeof raw.team === "string" ? raw.team.trim() : "";
	if (!/^[a-z0-9-]+$/u.test(team)) return { error: "task.team 必须给出合法的团队名（[a-z0-9-]+）。" };
	const idRaw = raw.id;
	const id = idRaw === undefined || idRaw === null ? "" : (typeof idRaw === "string" ? idRaw.trim() : "");
	if (op === "assign") {
		if (id !== "") return { error: "task.op=assign 的任务号由插件分配，不要传 task.id——要操作已有任务请用 claim / done / block / finish / notify。" };
	} else {
		if (id === "") return { error: `task.op=${op} 需要 task.id（形如 t-7）。` };
		if (!TASK_ID_RE.test(id)) return { error: `task.id 形状非法（「${id}」）——必须是 t-<数字>。` };
	}
	const keyRaw = raw.key;
	if (keyRaw !== undefined && keyRaw !== null && typeof keyRaw !== "string") return { error: "task.key 必须是字符串（调用方稳定重试键）。" };
	const key = typeof keyRaw === "string" ? keyRaw.trim() : "";
	if (op === "assign" && key === "") return { error: "task.op=assign 必须给 task.key（调用方稳定重试键；同 key 同内容只分一次号）。" };
	if ([...key].length > 128) return { error: "task.key 过长（最多 128 码点）。" };
	let summary = "";
	if (raw.summary !== undefined && raw.summary !== null) {
		if (typeof raw.summary !== "string") return { error: "task.summary 必须是字符串（落盘短摘要，不要放整段私信/凭据）。" };
		summary = safeSummary(raw.summary);
		if ([...summary].length > SUMMARY_LIMIT) return { error: `task.summary 超过 ${SUMMARY_LIMIT} 码点上限（共享黑板只放短摘要，不截断）。` };
	}
	return { value: { op, team, id, key, summary } };
}

function journalDirectory() {
	const home = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
	return path.join(home, "team-agency", "task-journal");
}

/** journal file for one team + physical ledger path (partitioned; no cross-team mixing). */
export function taskJournalPath(team, file) {
	const canonical = canonicalLedgerPath(file);
	const digest = hashText(`${team.name}\u0000${canonical}`).slice(0, 32);
	return path.join(journalDirectory(), `${digest}.json`);
}

function emptyJournal(team, file) {
	return { schema: 1, team: team.name, ledgerPath: canonicalLedgerPath(file), assignments: {}, ops: {}, opKeys: {} };
}

async function loadJournal(team, file) {
	const journalPath = taskJournalPath(team, file);
	try {
		const raw = await readFile(journalPath, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("journal 顶层不是对象");
		if (parsed.team !== team.name || parsed.ledgerPath !== canonicalLedgerPath(file)) throw new Error("journal 分区标识不一致");
		if (parsed.assignments === null || typeof parsed.assignments !== "object") parsed.assignments = {};
		if (parsed.ops === null || typeof parsed.ops !== "object") parsed.ops = {};
		if (parsed.opKeys === null || typeof parsed.opKeys !== "object") parsed.opKeys = {};
		return { journal: parsed, path: journalPath };
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { journal: emptyJournal(team, file), path: journalPath };
		return { error: `task journal 无法读取（${journalPath}：${describeError(error)}）；拒绝受管任务写入，请人工核对` };
	}
}

async function saveJournal(journal, journalPath) {
	await mkdir(path.dirname(journalPath), { recursive: true });
	const tmp = `${journalPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	let created = false;
	let renamed = false;
	try {
		const handle = await open(tmp, "wx", 0o600);
		created = true;
		try {
			await handle.writeFile(JSON.stringify(journal, null, 2) + "\n", "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, journalPath);
		renamed = true;
	} finally {
		if (created && !renamed) {
			try { await rm(tmp, { force: true }); } catch { /* best-effort */ }
		}
	}
}

function rowHasOpId(row, opId) {
	return typeof row?.raw === "string" && row.raw.includes(`opId=${opId}`);
}

/** Reconcile intent/recorded receipts by opId across live + archive rows. */
function reconcileJournal(journal, snapshot) {
	let changed = false;
	for (const op of Object.values(journal.ops)) {
		if (op.status === "intent") {
			const found = snapshot.rows.some((row) => rowHasOpId(row, op.opId));
			if (found) {
				op.status = "recorded";
				op.ledger = "recorded";
				op.delivery = "recorded";
				changed = true;
			}
		}
		if (op.status === "recorded" && op.delivery === "recorded") {
			// 已提交但未开始发送/无投递回执：保持 recorded；重复 key 时按 unknown 对待，不自动重投。
		}
		const assignment = op.op === "assign" ? journal.assignments[op.taskId] : undefined;
		if (assignment !== undefined && assignment.opId === op.opId && assignment.status === "intent" && op.status === "recorded") {
			assignment.status = "recorded";
			changed = true;
		}
	}
	return changed;
}

function computeState(snapshot, taskId, assignee) {
	const rows = snapshot.rows
		.filter((row) => row.task === taskId && row.author === assignee && (row.kind === "claim" || row.kind === "done" || row.kind === "block"))
		.sort((left, right) => left.seq - right.seq);
	return rows.length === 0 ? { state: null, rows } : { state: rows[rows.length - 1].kind, rows };
}

function findLatestOp(journal, taskId, opName, assignee) {
	let latest = null;
	for (const op of Object.values(journal.ops)) {
		if (op.taskId !== taskId || op.assignee !== assignee) continue;
		if (opName !== undefined && op.op !== opName) continue;
		if (latest === null || String(op.createdAt ?? "") >= String(latest.createdAt ?? "")) latest = op;
	}
	return latest;
}

function deliveryOf(op) {
	if (op === null || op === undefined) return { delivery: "none", reason: "" };
	const d = op.delivery;
	// t-99: "none" is an explicit reading for a synthetic noop receipt (e.g. finish on a
	// task already done via done): do not fall through to "unknown" (which means the
	// ledger recorded something but its delivery receipt was lost).
	if (d === "delivered" || d === "refused" || d === "no-agent" || d === "none") return { delivery: d, reason: op.reason ?? "" };
	if (op.status === "intent") return { delivery: "none", reason: "此前意图未落账；不重投" };
	return { delivery: "unknown", reason: op.reason ?? "此前操作已记账但没有最终投递回执；不自动重投，如需补发请用 task.op=notify" };
}

function receiptOf(op, teamName, duplicate, overrideReason = "") {
	const fromOp = deliveryOf(op);
	return {
		team: op?.team ?? teamName,
		id: op?.taskId ?? null,
		opId: op?.opId ?? "",
		op: op?.op ?? "",
		ledger: op?.ledger ?? "recorded",
		delivery: fromOp.delivery,
		duplicate: duplicate === true,
		reason: overrideReason !== "" ? overrideReason : fromOp.reason,
	};
}

/** Pure permission/tenure/state validation. Never writes; used before approval and again under the ledger lock with the latest policy/journal. */
function validateTaskAction({ team, journal, snapshot, task, caller, targetId, checkState = true }) {
	const coordinator = roleHolderOf(team, COORDINATOR_ROLE);
	if (task.op === "assign") {
		if (coordinator === null || coordinator !== caller) {
			return { error: `只有团队 ${team.name} 的现任协调者可以 assign（现任 ${coordinator ?? "空缺"}，调用方 ${caller}）。` };
		}
		const assigneeRole = memberRoleOf(team, targetId);
		if (assigneeRole === null) return { error: `assign 只支持本队在位角色（目标会话 ${targetId} 不是团队 ${team.name} 的现任角色成员）。` };
		if (targetId === caller) return { error: "不能把任务指派给自己（协调者请指派给其他现任成员）。" };
		return { ok: true, assigneeRole };
	}
	const assignment = journal.assignments[task.id];
	if (assignment === undefined) {
		const marker = snapshot.rows.find((entry) => entry.task === task.id && entry.raw.includes(TASK_MARKER_PREFIX));
		return { error: marker !== undefined
			? `task ${task.id} 带受管标记但 task journal 中没有指派记录；不信任手写标记，拒绝操作（请人工核对）。`
			: `task ${task.id} 没有受管指派；先用 task.op=assign 由协调者指派。` };
	}
	if (assignment.team !== team.name || assignment.ledgerPath !== canonicalLedgerPath(blackboardPaths(team).tasks)) {
		return { error: `task ${task.id} 的指派分区与当前团队/台账不一致；拒绝操作。` };
	}
	if (assignment.status !== "recorded") return { error: `task ${task.id} 的指派尚未完成记账（status=${assignment.status}）；拒绝操作（可重试 assign 同 key 补收据）。` };
	const currentCoordinator = roleHolderOf(team, COORDINATOR_ROLE);
	if (task.op === "notify") {
		if (caller !== assignment.assignee && caller !== currentCoordinator) return { error: `task.op=notify 只能由原被指派会话 ${assignment.assignee} 或现任协调者发起（当前 ${caller}）。` };
		if (targetId !== assignment.assignee && targetId !== currentCoordinator) return { error: `task.op=notify 的目标必须是原被指派会话 ${assignment.assignee} 或现任协调者 ${currentCoordinator ?? "（空缺）"}。` };
		return { ok: true, assigneeRole: assignment.assigneeRole, assignment, state: null };
	}
	if (caller !== assignment.assignee) return { error: `受管任务 ${task.id} 只能由被指派会话 ${assignment.assignee} 提交 ${task.op}（当前 ${caller} 无权）。` };
	const assigneeRole = assignment.assigneeRole;
	if (roleHolderOf(team, assigneeRole) !== assignment.assignee) {
		return { error: `受管任务 ${task.id} 指派给 ${assigneeRole} 的原持有人 ${assignment.assignee}，该角色现任已变化 ⇒ needs-reassign；请协调者重新指派（不按同名/新持有人自动改派）。` };
	}
	if (currentCoordinator === null || targetId !== currentCoordinator) {
		return { error: `task.op=${task.op} 必须发给当前协调者（现任 ${currentCoordinator ?? "空缺"}，目标 ${targetId}）。` };
	}
	const state = computeState(snapshot, task.id, assignment.assignee);
	if (checkState && task.op === "claim") {
		if (state.state === "claim") return { duplicateState: true, latest: findLatestOp(journal, task.id, "claim", assignment.assignee), reason: "同 actor 同状态已 claim，未重复写入" };
		if (state.state === "done") return { error: `受管任务 ${task.id} 已完成（done），不能再 claim。` };
	} else if (checkState && task.op === "block") {
		if (state.state === "block") return { duplicateState: true, latest: findLatestOp(journal, task.id, "block", assignment.assignee), reason: "同 actor 同状态已 block，未重复写入" };
		if (state.state !== "claim") return { error: `受管任务 ${task.id} 的 block 需要本轮有效 claim（当前状态 ${state.state ?? "无"}）；先 claim。` };
	} else if (checkState && task.op === "done") {
		if (state.state === "done") return { duplicateState: true, latest: findLatestOp(journal, task.id, "done", assignment.assignee), reason: "同 actor 同状态已 done，未重复写入" };
		if (state.state !== "claim") return { error: `受管任务 ${task.id} 的 done 需要本轮有效 claim（当前状态 ${state.state ?? "无"}）；先 claim（block 后需重新 claim）。` };
	} else if (checkState && task.op === "finish") {
		if (state.state === "done") return { duplicateState: true, latest: findLatestOp(journal, task.id, "finish", assignment.assignee), reason: "任务已完成 done，无需再次 finish —— 本次为 noop duplicate，未写入台账、未发送" };
	}
	return { ok: true, assigneeRole, assignment, state };
}

function formatOne(receipt) {
	const lines = [`台账操作：${receipt.op || "?"} team=${receipt.team} task=${receipt.id ?? "-"} opId=${receipt.opId || "-"} ledger=${receipt.ledger} duplicate=${receipt.duplicate === true}`];
	lines.push(`投递：${receipt.delivery}${receipt.reason ? `（${receipt.reason}）` : ""}`);
	return lines.join("\n");
}
export function formatTaskReceipt(receipt) {
	return formatOne(receipt);
}

function lockError(error) {
	return errorCode(error) === "ELOCKED" ? error.message : describeError(error);
}

/**
 * Run one explicit task operation.
 * @returns {Promise<{ok:true,receipt:object}|{ok:false,error:string}>}
 */
export async function runTaskOperation(input) {
	const { ctx, policy, sender, exec, payload, meta, targetExpr, task: rawTask, deliverToTarget, prepareDelivery, commitDelivery, addressOptions = {} } = input;
	const normalized = normalizeTask(rawTask);
	if (normalized.error !== undefined) return { ok: false, error: normalized.error };
	const task = normalized.value;
	const initialAuthority = authoritativePolicyView(policy);
	if (initialAuthority.error !== undefined) return { ok: false, error: `${initialAuthority.error}；拒绝 task 操作。` };
	const initialView = initialAuthority.view;
	const team = (initialView.teams ?? []).find((candidate) => candidate.name === task.team) ?? null;
	if (team === null) return { ok: false, error: `团队 ${task.team} 不在注册表中。` };
	if (typeof team.workspace !== "string" || team.workspace === "") return { ok: false, error: `团队 ${task.team} 没有 workspace 记录，黑板根目录未知。` };
	const file = blackboardPaths(team).tasks;
	const resolved = resolveAddress(targetExpr, initialView.teams, sender.id, { ...addressOptions, allowBroadcast: false });
	if (resolved.error !== undefined) return { ok: false, error: resolved.error };
	if (resolved.rows.length !== 1) return { ok: false, error: "task 操作首版只支持单目标，且必须恰好解析到一个目标。" };
	const row = resolved.rows[0];
	if (row.sessionId === undefined) return { ok: false, error: `目标角色当前空缺或未注册：${row.detail}` };
	const targetId = row.sessionId;
	const caller = sender.id;
	const metaBase = meta !== null && meta !== undefined && typeof meta === "object" ? { ...meta } : null;
	if (task.op === "assign") {
		if (metaBase !== null && metaBase.ref !== undefined && metaBase.ref !== null) {
			return { ok: false, error: "task.op=assign 会自动填写 meta.ref=新任务号；请不要自带 meta.ref。" };
		}
	} else if (metaBase !== null && metaBase.ref !== undefined && metaBase.ref !== null && metaBase.ref !== task.id) {
		return { ok: false, error: `meta.ref（${metaBase.ref}）与 task.id（${task.id}）冲突；不改写、不截断。` };
	}
	const digest = hashText(JSON.stringify({
		op: task.op,
		team: task.team,
		id: task.id,
		assignee: targetId,
		summary: task.summary,
		message: payload,
		metaType: metaBase?.type ?? null,
		metaPri: metaBase?.pri ?? null,
		metaRef: metaBase?.ref ?? null,
	}));
	// B2: pure permission/tenure/state preflight BEFORE any approval dialog or trust change.
	let preJournal = null;
	let preVerdict = null;
	let preExisting = undefined;
	try {
		const preAuthority = authoritativePolicyView(policy);
		if (preAuthority.error !== undefined) return { ok: false, error: `${preAuthority.error}；拒绝 task 操作（权限预检 fail-closed）。` };
		const preView = preAuthority.view;
		const preTeam = (preView.teams ?? []).find((candidate) => candidate.name === task.team) ?? null;
		if (preTeam === null || preTeam.workspace !== team.workspace || blackboardPaths(preTeam).tasks !== file) {
			return { ok: false, error: `团队 ${task.team} 在调用期间已被修改/删除重建，拒绝操作（请重新读取名册）。` };
		}
		const preSnapshot = await readLedgerSnapshot(file);
		if (preSnapshot.issues.length > 0) return { ok: false, error: `tasks.md 台账损坏/待核对，拒绝写入：${formatLedgerIssues(preSnapshot)}` };
		const preLoaded = await loadJournal(preTeam, file);
		if (preLoaded.error !== undefined) return { ok: false, error: preLoaded.error };
		preJournal = preLoaded.journal;
		reconcileJournal(preJournal, preSnapshot);
		// R2-1: an already-committed op is returned by its idempotency key BEFORE
		// permission/tenure/state revalidation, so a later rotation or state change
		// does not hide the old receipt (including delivery=unknown).
		const preOpKey = task.key === "" ? "" : `${task.op}:${caller}:${task.key}`;
		if (preOpKey !== "") {
			const preId = preJournal.opKeys[preOpKey];
			preExisting = preId === undefined ? undefined : preJournal.ops[preId];
			if (preExisting !== undefined && preExisting.digest !== digest) return { ok: false, error: `幂等键冲突：${preOpKey} 已用于不同内容（旧任务 ${preExisting.taskId ?? "?"}）；请换 key。` };
			if (preExisting !== undefined && preExisting.status !== "intent") {
				return { ok: true, receipt: receiptOf(preExisting, task.team, true) };
			}
		}
		preVerdict = validateTaskAction({ team: preTeam, journal: preJournal, snapshot: preSnapshot, task, caller, targetId });
		if (preVerdict.error !== undefined) return { ok: false, error: preVerdict.error };
		if (preVerdict.duplicateState === true) {
			const fallback = { op: task.op, team: task.team, taskId: task.id, opId: "", ledger: "noop", delivery: "none" };
			return { ok: true, receipt: receiptOf(preVerdict.latest ?? fallback, task.team, true, preVerdict.reason) };
		}
	} catch (error) {
		return { ok: false, error: `task 操作预检失败：${lockError(error)}` };
	}
	// Approval/precheck runs BEFORE any journal intent or ledger write. When the
	// split preflight is supplied (production wiring), a refusal here writes nothing.
	let preparedDelivery = null;
	let firstContactSettled = false;
	const preparedPath = typeof prepareDelivery === "function" && typeof commitDelivery === "function";
	const releaseResidentLock = preparedPath && isResidentSessionId(targetId) ? await acquireResidentSendLock(targetId, sender.id) : () => {};
	try {
	if (preparedPath) {
		let shouldPrepare = !(preExisting !== undefined && preExisting.status !== "intent");
		const keyForPeek = task.key === "" ? "" : `${task.op}:${caller}:${task.key}`;
		if (keyForPeek !== "") {
			try {
				const loaded = await loadJournal(team, file);
				if (loaded.error === undefined) {
					const existingId = loaded.journal.opKeys[keyForPeek];
					const existing = existingId === undefined ? undefined : loaded.journal.ops[existingId];
					if (existing !== undefined && existing.status !== "intent") shouldPrepare = false;
				}
			} catch { /* fall through to preflight; lock rechecks */ }
		}
		if (shouldPrepare) {
			const pre = await prepareDelivery(ctx, policy, sender, exec, targetId, payload, metaBase, { deferTrust: true, addressBinding: row.binding });
			if (pre === null || typeof pre !== "object" || pre.kind !== "prepared") {
				const reason = typeof pre?.text === "string" ? pre.text.replace(/^发送失败：/u, "") : "投递预检/批准未通过（零建账）";
				return { ok: false, error: reason };
			}
			preparedDelivery = pre.prepared;
		}
	}

	let outcome;
	try {
		outcome = await withLedgerLock(file, async () => {
			const snapshot = await readLedgerSnapshot(file);
			if (snapshot.issues.length > 0) return { error: `tasks.md 台账损坏/待核对，拒绝写入：${formatLedgerIssues(snapshot)}` };
			const lockAuthority = authoritativePolicyView(policy);
			if (lockAuthority.error !== undefined) return { error: `${lockAuthority.error}；锁内权限复核 fail-closed，拒绝写入。` };
			const lockView = lockAuthority.view;
			const lockTeam = (lockView.teams ?? []).find((candidate) => candidate.name === task.team) ?? null;
			if (lockTeam === null || lockTeam.workspace !== team.workspace || blackboardPaths(lockTeam).tasks !== file) {
				return { error: `团队 ${task.team} 在审批/等待锁期间已修改、删除或重建；拒绝写入，未自动改投。` };
			}
			const loaded = await loadJournal(lockTeam, file);
			if (loaded.error !== undefined) return { error: loaded.error };
			const journal = loaded.journal;
			if (reconcileJournal(journal, snapshot)) await saveJournal(journal, loaded.path);
			const opKey = task.key === "" ? "" : `${task.op}:${caller}:${task.key}`;
			const lookup = () => {
				if (opKey === "") return undefined;
				const opId = journal.opKeys[opKey];
				return opId === undefined ? undefined : journal.ops[opId];
			};
			let existing = lookup();
			if (existing !== undefined) {
				if (existing.digest !== digest) {
					return { error: `幂等键冲突：${opKey} 已用于不同内容（旧任务 ${existing.taskId ?? "?"}）；请换 key。` };
				}
				if (existing.status === "intent") {
					if (snapshot.rows.some((entry) => rowHasOpId(entry, existing.opId))) {
						existing.status = "recorded";
						existing.ledger = "recorded";
						existing.delivery = "recorded";
						if (existing.op === "assign" && journal.assignments[existing.taskId]?.opId === existing.opId) journal.assignments[existing.taskId].status = "recorded";
						await saveJournal(journal, loaded.path);
					} else {
						delete journal.ops[existing.opId];
						delete journal.opKeys[opKey];
						for (const [taskId, assignment] of Object.entries(journal.assignments)) {
							if (assignment.opId === existing.opId) delete journal.assignments[taskId];
						}
						existing = undefined;
					}
				}
				if (existing !== undefined) return { duplicate: true, op: existing };
			}

			const taskId = task.id;
			const verdict = validateTaskAction({ team: lockTeam, journal, snapshot, task, caller, targetId });
			if (verdict.error !== undefined) return { error: verdict.error };
			if (verdict.duplicateState === true) return { duplicateState: true, latest: verdict.latest, reason: verdict.reason };
			const assigneeRole = verdict.assigneeRole ?? null;

			const opId = randomUUID();
			let nextTask = taskId;
			let specs = [];
			if (task.op === "assign") {
				const next = snapshot.maxTask + 1;
				if (!Number.isSafeInteger(next)) return { error: `tasks.md 的 kind=plan 分配被拒绝——已登记的最大号 ${snapshot.maxTask} 加一之后超出安全整数范围。` };
				nextTask = `t-${next}`;
				specs = [{ kind: "plan", taskId: nextTask, body: markerBody("assign", opId, targetId, nextTask, task.summary) }];
			} else if (task.op === "claim") {
				specs = [{ kind: "claim", taskId, body: markerBody("claim", opId, caller, taskId, task.summary) }];
			} else if (task.op === "block") {
				specs = [{ kind: "block", taskId, body: markerBody("block", opId, caller, taskId, task.summary) }];
			} else if (task.op === "done") {
				specs = [{ kind: "done", taskId, body: markerBody("done", opId, caller, taskId, task.summary) }];
			} else if (task.op === "finish") {
				const state = computeState(snapshot, taskId, caller).state;
				if (state !== "claim") specs.push({ kind: "claim", taskId, body: markerBody("finish", opId, caller, taskId, task.summary) });
				specs.push({ kind: "done", taskId, body: markerBody("finish", opId, caller, taskId, task.summary) });
			}
			let nextSeq = snapshot.maxSeq + 1;
			for (const spec of specs) {
				if (!Number.isSafeInteger(nextSeq)) return { error: `tasks.md 的 seq 超出安全整数范围（${snapshot.maxSeq} + 1）；拒绝写入。` };
				spec.seq = nextSeq;
				nextSeq += 1;
			}
			const now = new Date().toISOString();
			const opRecord = {
				opId,
				op: task.op,
				team: lockTeam.name,
				taskId: nextTask,
				assignee: task.op === "assign" ? targetId : caller,
				key: task.key,
				opKey,
				digest,
				summary: task.summary,
				targetId,
				targetExpr: targetExpr,
				status: specs.length === 0 ? "recorded" : "intent",
				ledger: specs.length === 0 ? "noop" : "intent",
				delivery: "recorded",
				reason: "",
				createdAt: now,
				seqs: specs.map((spec) => spec.seq),
				rows: specs.map((spec) => ({ seq: spec.seq, kind: spec.kind, task: spec.taskId })),
			};
			journal.ops[opId] = opRecord;
			if (opKey !== "") journal.opKeys[opKey] = opId;
			if (task.op === "assign") {
				journal.assignments[nextTask] = {
					taskId: nextTask, team: lockTeam.name, ledgerPath: canonicalLedgerPath(file), assignee: targetId,
					assigneeRole, assigner: caller, key: task.key, opId, status: "intent", createdAt: now,
				};
			}
			await saveJournal(journal, loaded.path);
			if (specs.length > 0) {
				const lines = specs.map((spec) => tasksRow(spec.seq, now, task.op === "assign" ? caller : caller, spec.kind, spec.taskId, spec.body) + "\n").join("");
				try {
					await appendFile(file, lines, "utf8");
				} catch (error) {
					delete journal.ops[opId];
					if (opKey !== "") delete journal.opKeys[opKey];
					if (task.op === "assign") delete journal.assignments[nextTask];
					try { await saveJournal(journal, loaded.path); } catch { /* best-effort */ }
					return { error: `tasks.md 写入出错（${describeError(error)}）；台账未写入` };
				}
				opRecord.status = "recorded";
				opRecord.ledger = "recorded";
				opRecord.delivery = "recorded";
				if (task.op === "assign") journal.assignments[nextTask].status = "recorded";
				await saveJournal(journal, loaded.path);
			}
			return { opRecord, metaBase, targetId, file, duplicate: false };
		});
	} catch (error) {
		return { ok: false, error: `task 操作失败：${lockError(error)}` };
	}
	if (outcome.error !== undefined) return { ok: false, error: outcome.error };
	if (outcome.duplicate === true) return { ok: true, receipt: receiptOf(outcome.op, team.name, true) };
	if (outcome.duplicateState === true) {
		const fallback = { op: task.op, team: team.name, taskId: task.id, opId: "", ledger: "noop", delivery: "none" };
		return { ok: true, receipt: receiptOf(outcome.latest ?? fallback, team.name, true, outcome.reason) };
	}
	if (outcome.opRecord === undefined) return { ok: false, error: "task 操作没有产生结果（内部错误）。" };

	const opRecord = outcome.opRecord;
	const ledgerFile = outcome.file;
	const teamRef = { name: task.team };
	const finishWithoutSend = async (text) => {
		const failedOp = { ...opRecord, status: "done", delivery: "refused", deliveryText: text, reason: text, finishedAt: new Date().toISOString() };
		try {
			await withLedgerLock(ledgerFile, async () => {
				const loaded = await loadJournal(teamRef, ledgerFile);
				if (loaded.error !== undefined) throw new Error(loaded.error);
				loaded.journal.ops[opRecord.opId] = { ...(loaded.journal.ops[opRecord.opId] ?? opRecord), ...failedOp };
				await saveJournal(loaded.journal, loaded.path);
			});
		} catch (error) {
			return { ok: true, receipt: receiptOf(failedOp, task.team, false, `${text}；回执落盘失败：${lockError(error)}`) };
		}
		return { ok: true, receipt: receiptOf(failedOp, task.team, false) };
	};
	// B3: after approval and ledger accounting, re-check delivery gates + task tenure/assignment before sending.
	const postAuthority = authoritativePolicyView(policy);
	if (postAuthority.error !== undefined) return finishWithoutSend(`${postAuthority.error}；记账后复核拒绝送达。`);
	const postView = postAuthority.view;
	const postTeam = (postView.teams ?? []).find((candidate) => candidate.name === task.team) ?? null;
	if (postTeam === null || postTeam.workspace !== team.workspace || blackboardPaths(postTeam).tasks !== ledgerFile) {
		return finishWithoutSend(`团队 ${task.team} 在记账后已被修改、删除或重建，拒绝送达；未自动改投。`);
	}
	try {
		const postSnapshot = await readLedgerSnapshot(ledgerFile);
		if (postSnapshot.issues.length > 0) return finishWithoutSend(`tasks.md 台账在记账后损坏/待核对：${formatLedgerIssues(postSnapshot)}；拒绝送达。`);
		const postLoaded = await loadJournal(postTeam, ledgerFile);
		if (postLoaded.error !== undefined) return finishWithoutSend(postLoaded.error);
		const postVerdict = validateTaskAction({ team: postTeam, journal: postLoaded.journal, snapshot: postSnapshot, task, caller, targetId, checkState: false });
		if (postVerdict.error !== undefined) return finishWithoutSend(`${postVerdict.error}（记账后复核：拒绝送达，未自动改投）`);
	} catch (error) {
		return finishWithoutSend(`记账后复核失败（${lockError(error)}）；拒绝送达。`);
	}
	if (preparedDelivery !== null) {
		const deliveryRecheck = await revalidatePreparedDelivery(ctx, policy, preparedDelivery);
		if (!deliveryRecheck.ok) return finishWithoutSend(deliveryRecheck.outcome?.text ?? "批准后投递条件已变化，拒绝送达。");
	}
	// sending 状态在投递前落盘；落不了盘就不发送（避免未知状态被当作可重投）。
	try {
		await withLedgerLock(ledgerFile, async () => {
			const loaded = await loadJournal(teamRef, ledgerFile);
			if (loaded.error !== undefined) throw new Error(loaded.error);
			const op = loaded.journal.ops[opRecord.opId];
			if (op === undefined) throw new Error("journal 中找不到本次 op");
			op.status = "sending";
			op.delivery = "sending";
			await saveJournal(loaded.journal, loaded.path);
		});
	} catch (error) {
		return { ok: true, receipt: receiptOf({ ...opRecord, status: "unknown", delivery: "unknown", reason: `无法记录 sending，未发送：${lockError(error)}` }, team.name, false, `无法记录 sending，未发送：${lockError(error)}`) };
	}
	if (preparedDelivery !== null && Array.isArray(preparedDelivery.trustChanges) && preparedDelivery.trustChanges.length > 0) {
		try {
			await applyTrustChanges(policy, preparedDelivery.trustChanges);
		} catch (error) {
			return finishWithoutSend(`发送失败：信任/配对变更落盘失败（${describeError(error)}），未发送。`);
		}
	}
	// B3-R: trust application may wait on file locks; re-check task tenure/permission
	// against the latest authoritative view immediately before enqueue.
	try {
		const finalAuthority = authoritativePolicyView(policy);
		if (finalAuthority.error !== undefined) return finishWithoutSend(`${finalAuthority.error}；发送前复核拒绝送达。`);
		const finalTeam = (finalAuthority.view.teams ?? []).find((candidate) => candidate.name === task.team) ?? null;
		if (finalTeam === null || finalTeam.workspace !== team.workspace || blackboardPaths(finalTeam).tasks !== ledgerFile) {
			return finishWithoutSend(`团队 ${task.team} 在发送前已修改、删除或重建；拒绝送达，未自动改投。`);
		}
		const finalSnapshot = await readLedgerSnapshot(ledgerFile);
		if (finalSnapshot.issues.length > 0) return finishWithoutSend(`tasks.md 台账在发送前损坏/待核对：${formatLedgerIssues(finalSnapshot)}；拒绝送达。`);
		const finalLoaded = await loadJournal(finalTeam, ledgerFile);
		if (finalLoaded.error !== undefined) return finishWithoutSend(finalLoaded.error);
		const finalVerdict = validateTaskAction({ team: finalTeam, journal: finalLoaded.journal, snapshot: finalSnapshot, task, caller, targetId, checkState: false });
		if (finalVerdict.error !== undefined) return finishWithoutSend(`${finalVerdict.error}（发送前复核：拒绝送达，未自动改投）`);
	} catch (error) {
		return finishWithoutSend(`发送前复核失败（${lockError(error)}）；拒绝送达。`);
	}
	if (preparedDelivery !== null) {
		const finalRecheck = await revalidatePreparedDelivery(ctx, policy, preparedDelivery);
		if (!finalRecheck.ok) return finishWithoutSend(finalRecheck.outcome?.text ?? "发送前复验未通过，拒绝送达。");
	}
	const deliveryMeta = outcome.metaBase !== null ? { ...outcome.metaBase, ref: opRecord.taskId } : { ref: opRecord.taskId };
	let delivered;
	try {
		if (preparedDelivery !== null) {
			delivered = await commitDelivery(preparedDelivery, deliveryMeta);
		} else {
			// t-96: deliverToTarget acquires the same resident+sender lock itself;
			// release our (unused) lock first so this fallback cannot self-deadlock.
			releaseResidentLock();
			delivered = await deliverToTarget(ctx, policy, sender, exec, outcome.targetId, payload, deliveryMeta);
		}
	} catch (error) {
		const exceptionOutcome = "unknown";
		delivered = { outcome: exceptionOutcome, text: `投递异常：${describeError(error)}` };
	}
	const delivery = delivered?.outcome ?? "unknown";
	if (preparedDelivery !== null && !firstContactSettled) {
		// t-96: mark settled BEFORE awaiting; a delivered outcome must never reach
		// the finally fallback that releases a reservation as if it were refused.
		firstContactSettled = true;
		await settleFirstContactAfterDelivery(ctx, preparedDelivery, delivery === "delivered" ? "delivered" : delivery === "refused" ? "refused" : "unknown");
	}
	const deliveryText = typeof delivered?.text === "string" ? delivered.text : "";
	const reason = delivery === "delivered" ? "" : deliveryText;
	const finalOp = {
		...opRecord,
		status: "done",
		delivery,
		deliveryText,
		reason,
		finishedAt: new Date().toISOString(),
	};
	try {
		await withLedgerLock(ledgerFile, async () => {
			const loaded = await loadJournal(teamRef, ledgerFile);
			if (loaded.error !== undefined) throw new Error(loaded.error);
			loaded.journal.ops[opRecord.opId] = { ...loaded.journal.ops[opRecord.opId], ...finalOp };
			await saveJournal(loaded.journal, loaded.path);
		});
	} catch (error) {
		const note = `投递回执落盘失败（${lockError(error)}）；结果 ${delivery}`;
		return { ok: true, receipt: receiptOf(finalOp, team.name, false, reason === "" ? note : `${reason}；${note}`) };
	}
	return { ok: true, receipt: receiptOf(finalOp, team.name, false) };
	} finally {
		if (preparedDelivery !== null && !firstContactSettled) {
			await settleFirstContactAfterDelivery(ctx, preparedDelivery, "refused");
		}
		releaseResidentLock();
	}
}

/**
 * Old `team_agency_team_append file=tasks` guard: managed tasks (journal assignment)
 * accept claim/block/done only from the assigned session, in the same state order
 * (claim → block → resume claim → done; repeated state refused).
 */
export async function checkManagedAppend({ team, teamProvider, file, kind, task, author, snapshot }) {
	if (kind !== "claim" && kind !== "done" && kind !== "block") return { ok: true };
	const latestTeam = typeof teamProvider === "function" ? teamProvider() : team;
	if (latestTeam === null || latestTeam === undefined) return { ok: false, error: `团队 ${team?.name ?? "（未知）"} 已不在最新名册中；拒绝旧工具写入` };
	const loaded = await loadJournal(latestTeam, file);
	if (loaded.error !== undefined) return { ok: false, error: loaded.error };
	const journal = loaded.journal;
	const changed = reconcileJournal(journal, snapshot);
	const assignment = journal.assignments[task];
	if (assignment === undefined) {
		const marker = snapshot.rows.find((entry) => entry.task === task && entry.raw.includes(TASK_MARKER_PREFIX));
		if (marker !== undefined) return { ok: false, error: `task ${task} 带有受管标记但 task journal 中没有指派；不信任手写标记，拒绝旧工具写入（请人工核对）` };
		if (changed) await saveJournal(journal, loaded.path);
		return { ok: true };
	}
	if (assignment.status !== "recorded") return { ok: false, error: `受管任务 ${task} 的指派尚未完成记账（status=${assignment.status}）；拒绝写入` };
	if (assignment.assignee !== author) return { ok: false, error: `受管任务 ${task} 的 ${kind} 只能由被指派会话 ${assignment.assignee} 提交（当前 ${author} 无权）` };
	if (roleHolderOf(latestTeam, assignment.assigneeRole) !== assignment.assignee) {
		return { ok: false, error: `受管任务 ${task} 指派给 ${assignment.assigneeRole} 的原持有人 ${assignment.assignee}，该角色现任已变化 ⇒ needs-reassign；请协调者重新指派` };
	}
	const state = computeState(snapshot, task, author).state;
	if (kind === "claim") {
		if (state === "claim") return { ok: false, error: `受管任务 ${task} 已由 ${author} claim（同状态，拒绝重复写入）` };
		if (state === "done") return { ok: false, error: `受管任务 ${task} 已 done，不能再 claim` };
	} else if (kind === "block") {
		if (state === "block") return { ok: false, error: `受管任务 ${task} 已处于 block（拒绝重复写入）` };
		if (state !== "claim") return { ok: false, error: `受管任务 ${task} 的 block 需要本轮有效 claim（当前 ${state ?? "无"}）` };
	} else if (kind === "done") {
		if (state === "done") return { ok: false, error: `受管任务 ${task} 已 done（拒绝重复写入）` };
		if (state !== "claim") return { ok: false, error: `受管任务 ${task} 的 done 需要本轮有效 claim（当前 ${state ?? "无"}）` };
	}
	if (changed) await saveJournal(journal, loaded.path);
	return { ok: true };
}
