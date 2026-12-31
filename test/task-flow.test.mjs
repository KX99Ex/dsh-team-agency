// F4 定向测试：send.task 显式台账（assign/claim/done/block/finish/notify）、幂等、journal/收据、未知不重投、旧 team_append 同校验。
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendTaskLedger, readLedgerSnapshot } from "../lib/ledger-io.js";
import { checkManagedAppend, formatTaskReceipt, runTaskOperation, taskJournalPath } from "../lib/task-flow.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const root = await mkdtemp(path.join(os.tmpdir(), "dsh-agency-task-flow-"));
process.env.DSH_HOME = root;
const team = {
	name: "night-shift", workspace: root,
	roles: [
		{ role: "coordinator", current: "session-coord", pending: null, history: [] },
		{ role: "worker-a", current: "session-worker-a", pending: null, history: [] },
		{ role: "worker-b", current: "session-worker-b", pending: null, history: [] },
	],
};
const policy = { get: () => ({ teams: [team], receiveMode: "ask", pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [] }) };
const ctx = { agents: { get: (id) => (team.roles.some((role) => role.current === id) ? { id } : undefined) } };
const coord = { id: "session-coord" };
const workerA = { id: "session-worker-a" };
const workerB = { id: "session-worker-b" };
const ledgerFile = path.join(root, "team", team.name, "tasks.md");
const journalFile = taskJournalPath(team, ledgerFile);
const exists = async (file) => { try { await stat(file); return true; } catch { return false; } };
const lines = async (file = ledgerFile) => (await readFile(file, "utf8")).split("\n").filter((line) => line.trim() !== "");
let deliverCalls = [];
let deliverImpl = async (c, p, sender, exec, targetId, payload, meta) => ({ outcome: "delivered", text: `delivered to ${targetId}` });
const deliverToTarget = async (...args) => { deliverCalls.push(args); return deliverImpl(...args); };
const run = (task, { targetExpr = "team:night-shift/worker-a", sender = coord, payload = "任务消息", meta = null } = {}) => runTaskOperation({
	ctx, policy, sender, exec: {}, payload, meta, targetExpr, task, deliverToTarget,
});
const journal = async () => JSON.parse(await readFile(journalFile, "utf8"));

try {
	// 0) 普通发送（不调用 task-flow / 不带 task）不会产生 journal / 台账；这里先确认初始干净
	check("A81-ordinary-send-no-side-effect: 初始没有任何 task journal 或 tasks 台账（普通 send 不进入 task-flow；由 host 集成另锁）", !(await exists(journalFile)) && !(await exists(ledgerFile)));

	// 1) assign + 幂等 + 冲突 + 权限/成员预检零写
	{
		const assigned = await run({ op: "assign", team: "night-shift", key: "k1", summary: "修导入" }, { payload: "修复导入", meta: { type: "report", pri: "P1" } });
		const afterAssign = await lines();
		const call = deliverCalls.at(-1);
		const j1 = await journal();
		const taskRow = (await readLedgerSnapshot(ledgerFile)).rows.find((row) => row.task === "t-1");
		const duplicate = await run({ op: "assign", team: "night-shift", key: "k1", summary: "修导入" }, { payload: "修复导入", meta: { type: "report", pri: "P1" } });
		const conflict = await run({ op: "assign", team: "night-shift", key: "k1", summary: "修导入" }, { payload: "不同内容", meta: { type: "report", pri: "P1" } });
		const byWorker = await run({ op: "assign", team: "night-shift", key: "k2" }, { sender: workerA });
		const nonMember = await run({ op: "assign", team: "night-shift", key: "k3" }, { targetExpr: "session-outsider" });
		const afterDenied = await lines();
		check("A81-send-task-assign-idempotent: assign 由协调者分号 t-1、plan 行带 opId/assignee/taskRef 与短摘要；meta.ref 自动填 t-1；同 key 同内容返回旧号且不重投/不增行；不同内容冲突；非协调者/非成员零写", assigned.ok === true && assigned.receipt.id === "t-1" && assigned.receipt.ledger === "recorded" && assigned.receipt.duplicate === false && assigned.receipt.delivery === "delivered" && afterAssign.length === 1 && taskRow.raw.includes("[agency:v1 op=assign") && taskRow.raw.includes("opId=") && taskRow.raw.includes("assignee=session-worker-a") && taskRow.raw.includes("taskRef=t-1") && taskRow.raw.includes("修导入") && call[4] === "session-worker-a" && call[6]?.ref === "t-1" && duplicate.ok === true && duplicate.receipt.id === "t-1" && duplicate.receipt.duplicate === true && deliverCalls.length === 1 && (await lines()).length === 1 && conflict.ok === false && conflict.error.includes("幂等键冲突") && byWorker.ok === false && byWorker.error.includes("现任协调者") && nonMember.ok === false && nonMember.error.includes("只支持本队在位角色") && afterDenied.length === 1 && Object.keys(j1.assignments["t-1"]).includes("assigneeRole"));
	}

	// 2) claim / block / done 顺序与重复校验（旧/新工具共用状态校验）
	{
		const assign2 = await run({ op: "assign", team: "night-shift", key: "k4" }, { targetExpr: "team:night-shift/worker-b", payload: "做 B" });
		const before = await lines();
		const wrongActor = await run({ op: "claim", team: "night-shift", id: "t-2" }, { sender: workerA, targetExpr: "team:night-shift/coordinator" });
		const wrongTarget = await run({ op: "claim", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/worker-a" });
		const claim = await run({ op: "claim", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const claimDup = await run({ op: "claim", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const afterClaim = await lines();
		const block = await run({ op: "block", team: "night-shift", id: "t-2", summary: "等授权" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const blockDup = await run({ op: "block", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const doneAfterBlock = await run({ op: "done", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const resume = await run({ op: "claim", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const done = await run({ op: "done", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const doneDup = await run({ op: "done", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const rows = await lines();
		const t2Kinds = rows.map((line) => line.split("|")).filter((parts) => parts[4]?.trim() === "t-2").map((parts) => parts[3].trim());
		check("A81-send-task-state-machine: claim 仅被指派者、必须发给当前协调者；重复 claim/block/done 不增行；block 后需重新 claim 才可 done；t-2 行序列 plan,claim,block,claim,done", assign2.ok === true && wrongActor.ok === false && wrongActor.error.includes("只能由被指派会话") && wrongTarget.ok === false && wrongTarget.error.includes("当前协调者") && claim.ok === true && claim.receipt.delivery === "delivered" && claimDup.ok === true && claimDup.receipt.duplicate === true && afterClaim.length === before.length + 1 && block.ok === true && blockDup.receipt.duplicate === true && doneAfterBlock.ok === false && doneAfterBlock.error.includes("需要本轮有效 claim") && resume.ok === true && done.ok === true && doneDup.receipt.duplicate === true && t2Kinds.join(",") === "plan,claim,block,claim,done");
	}

	// 3) finish：被指派者明确同时 claim + done（两条相邻行，共 opId），重复不重写
	{
		const assign3 = await run({ op: "assign", team: "night-shift", key: "k5" }, { targetExpr: "team:night-shift/worker-a", payload: "小任务" });
		const before = await lines();
		const finish = await run({ op: "finish", team: "night-shift", id: "t-3", summary: "完成" }, { sender: workerA, targetExpr: "team:night-shift/coordinator" });
		const after = await lines();
		const finishDup = await run({ op: "finish", team: "night-shift", id: "t-3" }, { sender: workerA, targetExpr: "team:night-shift/coordinator" });
		const finishedRows = after.slice(before.length).map((line) => line.split("|"));
		const opIds = new Set(finishedRows.map((parts) => /opId=([^\s\]]+)/u.exec(parts[5])?.[1]));
		check("A81-send-task-finish: finish 在锁内追加相邻 claim+done 两行、同 opId、投递 delivered；重复 finish duplicate 且不再加行/重投", assign3.ok === true && finish.ok === true && finish.receipt.delivery === "delivered" && after.length === before.length + 2 && finishedRows[0][3].trim() === "claim" && finishedRows[1][3].trim() === "done" && finishedRows[0][4].trim() === "t-3" && finishedRows[1][4].trim() === "t-3" && opIds.size === 1 && finishDup.ok === true && finishDup.receipt.duplicate === true && (await lines()).length === after.length);
	}

	// 3b) t-99: finish on a task already done via done is a noop duplicate — never "unknown".
	{
		const beforeLines = await lines();
		const beforeJournal = await readFile(journalFile, "utf8");
		const beforeCalls = deliverCalls.length;
		const finishAfterDone = await run({ op: "finish", team: "night-shift", id: "t-2" }, { sender: workerB, targetExpr: "team:night-shift/coordinator" });
		const text = finishAfterDone.ok ? formatTaskReceipt(finishAfterDone.receipt) : "";
		check("A81-finish-after-done-noop: 已 done 后再 finish ⇒ duplicate=true / ledger=noop / delivery=none / opId 空；文案写明已完成 done、noop duplicate、未写入未发送且不含 unknown；台账与 journal 逐字节不变、不投递", finishAfterDone.ok === true && finishAfterDone.receipt.duplicate === true && finishAfterDone.receipt.ledger === "noop" && finishAfterDone.receipt.delivery === "none" && finishAfterDone.receipt.opId === "" && finishAfterDone.receipt.op === "finish" && finishAfterDone.receipt.reason.includes("任务已完成 done") && finishAfterDone.receipt.reason.includes("noop duplicate") && text.includes("ledger=noop duplicate=true") && text.includes("投递：none") && !text.includes("unknown") && (await lines()).length === beforeLines.length && (await readFile(journalFile, "utf8")) === beforeJournal && deliverCalls.length === beforeCalls);
	}

	// 4) 未知送达不重投；notify 显式补发
	{
		let failOnce = true;
		deliverImpl = async (c, p, sender, exec, targetId) => {
			if (failOnce) { failOnce = false; throw new Error("socket closed"); }
			return { outcome: "delivered", text: `delivered to ${targetId}` };
		};
		const callsBefore = deliverCalls.length;
		const unknown = await run({ op: "assign", team: "night-shift", key: "k6" }, { targetExpr: "team:night-shift/worker-a", payload: "可能中断" });
		const callsAfterUnknown = deliverCalls.length;
		const rowsAfterUnknown = await lines();
		const replay = await run({ op: "assign", team: "night-shift", key: "k6" }, { targetExpr: "team:night-shift/worker-a", payload: "可能中断" });
		const callsAfterReplay = deliverCalls.length;
		const notify = await run({ op: "notify", team: "night-shift", id: "t-4", key: "n1" }, { sender: coord, targetExpr: "team:night-shift/worker-a", payload: "补发内容" });
		const rowsAfterNotify = await lines();
		deliverImpl = async (c, p, sender, exec, targetId) => ({ outcome: "delivered", text: `delivered to ${targetId}` });
		check("A81-delivery-unknown-no-replay: assign 投递抛错 ⇒ 台账 recorded、delivery unknown；同 key 重试返回 duplicate+unknown 且不重投；task.op=notify 显式补发成功且不新增台账行", unknown.ok === true && unknown.receipt.ledger === "recorded" && unknown.receipt.delivery === "unknown" && unknown.receipt.duplicate === false && callsAfterUnknown === callsBefore + 1 && replay.ok === true && replay.receipt.duplicate === true && replay.receipt.delivery === "unknown" && callsAfterReplay === callsAfterUnknown && notify.ok === true && notify.receipt.op === "notify" && notify.receipt.delivery === "delivered" && deliverCalls.length === callsAfterReplay + 1 && rowsAfterNotify.length === rowsAfterUnknown.length);
	}

	// 5) 旧 team_append 同状态/作者校验（通过 appendTaskLedger 的 managedGuard，锁内执行）
	{
		const assign5 = await run({ op: "assign", team: "night-shift", key: "k7" }, { targetExpr: "team:night-shift/worker-a", payload: "旧工具测试" });
		const before = await lines();
		const guard = (info) => checkManagedAppend({ team, file: ledgerFile, ...info });
		const oldWrong = await appendTaskLedger({ file: ledgerFile, kind: "claim", taskArg: "t-5", text: "coord 冒充", author: "session-coord", managedGuard: guard });
		const oldClaim = await appendTaskLedger({ file: ledgerFile, kind: "claim", taskArg: "t-5", text: "旧工具 claim", author: "session-worker-a", managedGuard: guard });
		const oldClaimDup = await appendTaskLedger({ file: ledgerFile, kind: "claim", taskArg: "t-5", text: "旧工具重复 claim", author: "session-worker-a", managedGuard: guard });
		const oldBlock = await appendTaskLedger({ file: ledgerFile, kind: "block", taskArg: "t-5", text: "旧工具 block", author: "session-worker-a", managedGuard: guard });
		const oldDoneAfterBlock = await appendTaskLedger({ file: ledgerFile, kind: "done", taskArg: "t-5", text: "block 后直接 done", author: "session-worker-a", managedGuard: guard });
		const oldResume = await appendTaskLedger({ file: ledgerFile, kind: "claim", taskArg: "t-5", text: "旧工具 resume", author: "session-worker-a", managedGuard: guard });
		const oldDone = await appendTaskLedger({ file: ledgerFile, kind: "done", taskArg: "t-5", text: "旧工具 done", author: "session-worker-a", managedGuard: guard });
		check("A81-old-append-same-transition: 旧 team_append 对受管任务拒绝非被指派者 claim、重复 claim、block 后无 claim 的 done；被指派者按 claim→block→claim→done 全部接受（同一 transition 校验）", assign5.ok === true && oldWrong.error?.includes("只能由被指派会话") === true && oldClaim.ok === true && oldClaimDup.error?.includes("拒绝重复写入") === true && oldBlock.ok === true && oldDoneAfterBlock.error?.includes("需要本轮有效 claim") === true && oldResume.ok === true && oldDone.ok === true && (await lines()).length === before.length + 4);
	}

	// 5b) 审批/预检在写 journal/台账之前：拒绝 = 零建账、零投递、无 intent 落盘
	{
		const beforeLines = await lines();
		const beforeJournal = await readFile(journalFile, "utf8");
		let prepareCalls = 0;
		let commitCalls = 0;
		const refusedPreflight = await runTaskOperation({
			ctx, policy, sender: coord, exec: {}, payload: "会被拒绝", meta: null, targetExpr: "team:night-shift/worker-a",
			task: { op: "assign", team: "night-shift", key: "k9" }, deliverToTarget,
			prepareDelivery: async () => { prepareCalls += 1; return { outcome: "refused", text: "已取消：用户拒绝了本次发送。" }; },
			commitDelivery: async () => { commitCalls += 1; return { outcome: "delivered", text: "不应发生" }; },
		});
		check("A81-send-task-preflight-before-ledger: 审批/预检在 journal intent 与台账写入之前；prepare 拒绝 ⇒ 零建账（台账与 journal 逐字节不变）、零 commit、错误原因如实返回", refusedPreflight.ok === false && refusedPreflight.error.includes("已取消") && prepareCalls === 1 && commitCalls === 0 && (await lines()).length === beforeLines.length && (await readFile(journalFile, "utf8")) === beforeJournal);
	}

	// 6) 角色换任 ⇒ needs-reassign（不按角色名/新持有人自动改派）
	{
		const assign6 = await run({ op: "assign", team: "night-shift", key: "k8" }, { targetExpr: "team:night-shift/worker-a", payload: "换任测试" });
		const row = team.roles.find((entry) => entry.role === "worker-a");
		row.current = "session-worker-new";
		const reassign = await run({ op: "claim", team: "night-shift", id: "t-6" }, { sender: workerA, targetExpr: "team:night-shift/coordinator" });
		check("A81-rotation-needs-reassign: 指派后角色现任变化 ⇒ 原被指派者 claim 被拒绝并报 needs-reassign（不自动按同名/新持有人改派）", assign6.ok === true && reassign.ok === false && reassign.error.includes("needs-reassign"));
	}
} finally {
	delete process.env.DSH_HOME;
	await rm(root, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF4 TASK FLOW TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
