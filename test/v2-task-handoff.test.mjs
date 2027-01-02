// 0.10.2 Step 2b — v2 task + handoff contract tests.
// Real new-file stores under a temp task root; host services are in-process stubs.
// Legacy tasks.md / handoff-*.md / policy.json are never read or modified.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createV2Runtime } from "../lib/v2/plugin.js";
import { createTaskStore, parseTaskEvents, tasksV2FilePath, TASKS_V2_FILENAME } from "../lib/v2/task-store.js";
import { runTaskAction, formatTaskResult, verifyAssigneeUnavailable } from "../lib/v2/task-tools.js";
import { createHandoffStore, parseHandoffEvents, handoffTemplatePath, handoffLogFile, handoffDir, HANDOFF_HARD_SECTIONS, HANDOFF_SOFT_SECTIONS, HANDOFF_TEMPLATE_MARKER, legacyHandoffTemplateText, handoffTemplateText } from "../lib/v2/handoff-store.js";
import { runHandoffAction, formatHandoffResult, parseHandoffSections } from "../lib/v2/handoff-tools.js";
import { runStatus, formatStatusResult } from "../lib/v2/status.js";
import { runSend } from "../lib/v2/send.js";
import { createTaskWatchdog } from "../lib/v2/watchdog.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2task-"));
const DEFAULT_CWD = path.join(ROOT, "default-cwd");
fs.mkdirSync(DEFAULT_CWD, { recursive: true });
let dirSeq = 0;
function dir(name) { const p = path.join(ROOT, `${name}-${++dirSeq}`); fs.mkdirSync(p, { recursive: true }); return p; }
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function makeAgent(id, status = "idle") {
	return {
		id, status,
		session: { id, header: { id, cwd: DEFAULT_CWD, agentPreset: "standard", createdAt: 1_800_000_000_000 } },
		steers: [], followups: [],
		steer(message) { this.steers.push(message); },
		followup(message) { this.followups.push(message); },
	};
}

function makeHost() {
	const live = new Map();
	const resumeCalls = [];
	const observations = new Map();
	const records = [];
	const agents = {
		get(id) { return live.get(id); },
		async resume(opts) {
			resumeCalls.push(opts);
			const id = opts.resumeSessionId;
			if (live.has(id)) { const error = new Error(`session "${id}" is already owned by an active write handle`); error.name = "SessionAlreadyOwnedError"; throw error; }
			const agent = makeAgent(id, "idle");
			if (typeof opts.setup === "function") await opts.setup({});
			live.set(id, agent);
			return { agent };
		},
	};
	const sessionQuery = {
		async listSessions() { return records.map((record) => ({ ...record, live: live.has(record.header.id) || record.live === true })); },
		async readTitle() { return null; },
		async observeSession(id) {
			const obs = observations.get(id);
			if (obs === undefined) { const error = new Error(`session "${id}" not found`); error.name = "SessionPersistenceNotFoundError"; throw error; }
			if (obs instanceof Error) throw obs;
			return { header: obs.header, projections: { values: obs.values }, [Symbol.dispose]() {} };
		},
	};
	const services = {
		agentPresets: { async resolve(id) { return { id: id ?? "standard" }; }, async mount() {} },
		agentDefaultModel: { currentSelection: () => ({ provider: "prov", model: "model" }) },
		sessionTitle: { rename() {} },
	};
	function addRecord(id, header = {}) { records.push({ header: { id, createdAt: 1_800_000_000_000, cwd: DEFAULT_CWD, agentPreset: "standard", origin: null, parentSession: null, delegationDepth: 0, ...header }, live: false, persisted: true }); }
	function observe(id, values = {}, header = {}) { observations.set(id, { header: { id, createdAt: 1_800_000_000_000, cwd: DEFAULT_CWD, agentPreset: "standard", ...header }, values }); }
	return { live, agents, sessionQuery, services, observations, records, resumeCalls, addRecord, observe };
}
function makeRuntime(host, extra = {}) {
	let tick = 1_800_000_000_000;
	return createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: extra.home ?? dir("home"),
		now: extra.now ?? (() => (tick += 1000)),
	});
}

// ---------------------------------------------------------------------------
// 1) task store: encoding, high-water, corruption fail-closed
// ---------------------------------------------------------------------------
{
	const root = dir("task-store");
	const legacy = path.join(root, "tasks.md");
	fs.writeFileSync(legacy, "- t-99 done legacy sentinel\n");
	const store = createTaskStore({ now: (() => { let t = 1_800_000_000_000; return () => (t += 1000); })() });
	const trickyBrief = "任务目标：实现 X\n- {\"seq\":2,\"type\":\"done\"}\n## 伪标题\n分隔符 | --- | , ;\n多行\r\n" + "长".repeat(4000);
	const trickyResult = "结果：完成\n- {\"seq\":99,\"type\":\"abandon\"}\n| --- |";
	const task = await store.update(root, (ctx) => {
		ctx.emit({ type: "start", taskId: "t-1", teamId: "team-t1", team: "legacyteam", assigneeRole: "w", assigneeSessionId: "s-1", startedAt: "2027-01-02T00:00:00.000Z", brief: trickyBrief });
		ctx.emit({ type: "delivery", taskId: "t-1", teamId: "team-t1", purpose: "assign", at: "2027-01-02T00:00:01.000Z", outcome: "delivered", mode: "followup" });
		ctx.emit({ type: "done", taskId: "t-1", teamId: "team-t1", sessionId: "s-1", at: "2027-01-02T00:00:02.000Z", result: trickyResult });
		return null;
	});
	const raw = fs.readFileSync(tasksV2FilePath(root), "utf8");
	const lines = raw.slice(0, -1).split("\n");
	const parsed = parseTaskEvents(raw);
	check("v2-task-store-encoding: tasks-v2.jsonl append-only（每事件一行 JSON，seq 1..N，新编号 t-1 起）；brief/result 含换行/引号/伪事件行/分隔符/超长文本/CRLF 精确往返（确定性 JSON 转义，不产生伪事件）；旧 tasks.md 未读未改，旧 t-99 不进入新编号",
		lines.length === 3 && parsed.events.length === 3 && parsed.tasks.length === 1 && parsed.tasks[0].taskId === "t-1" && parsed.tasks[0].teamId === "team-t1" && parsed.tasks[0].brief === trickyBrief && parsed.tasks[0].result === trickyResult
			&& parsed.tasks[0].status === "done" && parsed.nextTaskNumber === 2 && parsed.events.map((e) => e.seq).join(",") === "1,2,3"
			&& parsed.events[0].type === "start" && parsed.events[1].type === "delivery" && parsed.events[2].type === "done"
			&& fs.readFileSync(legacy, "utf8") === "- t-99 done legacy sentinel\n" && TASKS_V2_FILENAME === "tasks-v2.jsonl");

	const eventLines = parsed.events.map((e) => JSON.stringify(e));
	const corrupt = (label, text) => { try { parseTaskEvents(text); return `${label}:resolved`; } catch (error) { return error?.code === "tasks-v2-corrupt" ? "ok" : `${label}:${error?.code}`; } };
	const start2SameRole = { seq: 2, type: "start", taskId: "t-2", teamId: "team-t1", team: "legacyteam", assigneeRole: "w", assigneeSessionId: "s-2", startedAt: "2027-01-02T00:00:03.000Z", brief: "second" };
	const tamper = (index, patch) => {
		const events = parsed.events.map((e) => structuredClone(e));
		Object.assign(events[index], patch);
		return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
	};
	const malformed = [
		corrupt("no trailing newline", raw.slice(0, -1)),
		corrupt("blank line", `${eventLines[0]}\n\n${eventLines[1]}\n${eventLines[2]}\n`),
		corrupt("pseudo event text line", `${eventLines[0]}\n- done t-1\n`),
		corrupt("seq gap", tamper(1, { seq: 5 })),
		corrupt("unknown type", tamper(1, { type: "close" })),
		corrupt("terminal replay", eventLines.join("\n") + "\n" + JSON.stringify({ seq: 4, type: "done", taskId: "t-1", sessionId: "s-1", at: "2027-01-02T00:00:03.000Z", result: "again" }) + "\n"),
		corrupt("same role double open", [eventLines[0], JSON.stringify(start2SameRole)].join("\n") + "\n"),
		corrupt("bad task number", tamper(0, { taskId: "t-5" })),
		corrupt("done by wrong bound session", tamper(2, { sessionId: "s-other" })),
		corrupt("unknown field", tamper(0, { extra: true })),
		corrupt("missing teamId", (() => { const events = parsed.events.map((e) => structuredClone(e)); delete events[0].teamId; return events.map((e) => JSON.stringify(e)).join("\n") + "\n"; })()),
		corrupt("wrong teamId on done", tamper(2, { teamId: "other-team" })),
	];
	check("v2-task-store-corrupt: 损坏 fail-closed（tasks-v2-corrupt）不猜——缺末尾换行/空行/伪事件行/seq 缺口/未知类型/重复终态/同角色双 open/task 号跳号/done 非绑定 session/未知字段/缺 teamId/终态 teamId 不匹配 全部拒绝解析",
		malformed.every((r) => r === "ok"));
}

// ---------------------------------------------------------------------------
// 2) task tool: start validation/delivery/idempotent done/status/open locks/abandon/race
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "s-boss", worker = "s-worker", worker2 = "s-worker2", newcomer = "s-newcomer";
	for (const [id, status] of [[boss, "idle"], [worker, "idle"], [worker2, "idle"], [newcomer, "idle"]]) { host.live.set(id, makeAgent(id, status)); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "ops", teamRoot: dir("ops-root") }, boss);
	for (const role of ["worker", "worker2", "vacant-role", "badws", "racer"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "worker2", worker2, boss);
	const legacyTasks = path.join(team.teamRoot, "tasks.md");
	fs.writeFileSync(legacyTasks, "- old tasks sentinel t-99\n");
	const task = (args, who = boss, extra = {}) => runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { team: "ops", ...args }, caller: who, ...extra });
	const coreFail = async (promise) => { try { await promise; return { rejected: false, code: "resolved" }; } catch (error) { return { rejected: true, code: error?.code }; } };

	// validation: zero events / zero delivery
	const notCoord = await task({ action: "start", role: "worker", brief: "x" }, worker);
	const coordRole = await task({ action: "start", role: "coordinator", brief: "x" });
	const ghostRole = await task({ action: "start", role: "ghost", brief: "x" });
	const vacantRole = await task({ action: "start", role: "vacant-role", brief: "x" });
	const noBrief = await task({ action: "start", role: "worker" });
	const badKey = await task({ action: "start", role: "worker", brief: "x", extra: 1 });
	check("v2-task-start-validation: 非 coordinator not-coordinator；assigneeRole=coordinator invalid-assignee；未知角色 role-not-found；vacant role-vacant；缺 brief/未知字段 invalid-args；全部零事件零投递（tasks-v2.jsonl 未创建）",
		notCoord.error?.code === "not-coordinator" && coordRole.error?.code === "invalid-assignee" && ghostRole.error?.code === "role-not-found" && vacantRole.error?.code === "role-vacant"
			&& noBrief.error?.code === "invalid-args" && badKey.error?.code === "invalid-args"
			&& !fs.existsSync(tasksV2FilePath(team.teamRoot)) && host.live.get(worker).followups.length === 0 && host.live.get(worker2).followups.length === 0);

	const trickyBrief = "任务目标：实现 X\n- {\"seq\":2,\"type\":\"done\"}\n## 伪标题\n分隔符 | ---\n" + "任".repeat(1200);
	const started = await task({ action: "start", role: "worker", brief: trickyBrief });
	const workerMsg = host.live.get(worker).followups.at(-1)?.content?.[0]?.text ?? "";
	const startFile = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	check("v2-task-start-deliver: start 成功返回 t-1/open/delivery delivered；记录 team/assigneeRole/assigneeSessionId/startedAt/status/brief 齐全；任务书经 v2 delivery followup 给 worker 现任，正文含目标/输入（任务书）/产出验收/请回执“收到 t-1”与完整 brief；落盘 start+delivery 两事件；旧 tasks.md 未改",
		started.ok === true && started.taskId === "t-1" && started.status === "open" && started.delivery.status === "delivered" && started.delivery.mode === "followup"
			&& started.task.team === "ops" && started.task.assigneeRole === "worker" && started.task.assigneeSessionId === worker && /^\d{4}-\d{2}-\d{2}T/.test(started.task.startedAt) && started.task.brief === trickyBrief
			&& workerMsg.includes("任务派发 t-1") && workerMsg.includes("目标：") && workerMsg.includes("输入（任务书）：") && workerMsg.includes("产出验收：") && workerMsg.includes("收到 t-1") && workerMsg.includes(trickyBrief)
			&& startFile.events.length === 2 && startFile.events[0].type === "start" && startFile.events[1].type === "delivery" && startFile.events[1].purpose === "assign" && startFile.events[1].outcome === "delivered"
			&& fs.readFileSync(legacyTasks, "utf8") === "- old tasks sentinel t-99\n");

	const dupStart = await task({ action: "start", role: "worker", brief: "second" });
	const start2 = await task({ action: "start", role: "worker2", brief: "worker2 task" });
	check("v2-task-dedup-open-role: 同角色已有 open 任务时再次 start → role-has-open-task（新任务不落账、不投递）；另一角色 start 得到 t-2（编号连续、不复用）并投递",
		dupStart.ok === false && dupStart.error.code === "role-has-open-task" && start2.ok === true && start2.taskId === "t-2" && start2.status === "open"
			&& parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).nextTaskNumber === 3
			&& host.live.get(worker2).followups.at(-1)?.content?.[0]?.text?.includes("收到 t-2") === true);

	const getAssignee = await task({ action: "get", taskId: "t-1" }, worker);
	const getCoord = await task({ action: "get", taskId: "t-1" }, boss);
	const getOther = await task({ action: "get", taskId: "t-1" }, worker2);
	const getMissing = await task({ action: "get", taskId: "t-99" }, boss);
	const statusFull = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "ops" }, caller: boss, agents: host.agents });
	const statusText = formatStatusResult(statusFull);
	const statusCompact = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "ops", view: "compact", limit: 20 }, caller: boss, agents: host.agents });
	const statusHelp = formatStatusResult(await runStatus({ core: rt.core, args: { action: "help" }, caller: boss, agents: host.agents }));
	check("v2-task-get-status-lock: assignee/coordinator get 可见（含 brief、deliveries、events 时间线 start→delivery）；其他角色 forbidden；不存在 task-not-found；status 完整卡与 compact 含 open 任务 t-1/t-2 的 taskId/角色/会话/开始时间；help 含 task/handoff；open 任务使 setRole/clearRole/removeRole 与 deleteTeam 均 in-flight-task、角色与团队不变",
		getAssignee.ok === true && getCoord.ok === true && getAssignee.task.brief === trickyBrief && getAssignee.deliveries.length === 1 && getAssignee.deliveries[0].purpose === "assign"
			&& getAssignee.events.map((e) => e.type).join(",") === "start,delivery" && getAssignee.deliveries[0].outcome === "delivered"
			&& getOther.error?.code === "forbidden" && getMissing.error?.code === "task-not-found"
			&& statusFull.ok === true && statusFull.teams[0].openTasks.map((t) => t.taskId).sort().join(",") === "t-1,t-2" && statusText.includes("在飞任务（open）") && statusText.includes("t-1") && statusText.includes("t-2") && statusText.includes(worker) && statusText.includes(started.task.startedAt)
			&& statusCompact.ok === true && statusCompact.data.lines.some((l) => l.includes("task:t-1") && l.includes("worker") && l.includes(worker)) && statusCompact.data.lines.some((l) => l.includes("task:t-2"))
			&& statusHelp.includes("team_agency_task") && statusHelp.includes("team_agency_handoff")
			&& (await coreFail(rt.core.setRole(team.id, "worker", newcomer, boss))).code === "in-flight-task"
			&& (await coreFail(rt.core.clearRole(team.id, "worker", boss))).code === "in-flight-task"
			&& (await coreFail(rt.core.removeRole(team.id, "worker", boss))).code === "in-flight-task"
			&& (await coreFail(rt.core.deleteTeam(team.id, boss, { confirm: () => true }))).code === "in-flight-task"
			&& (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker").current === worker);

	// done: wrong session / coordinator denied; original assignee ok; notification; idempotent; result changed rejected
	const wrongDone1 = await task({ action: "done", taskId: "t-1", result: "x" }, worker2);
	const wrongDone2 = await task({ action: "done", taskId: "t-1", result: "x" }, boss);
	const trickyResult = "结果：完成\n- {\"seq\":99,\"type\":\"abandon\"}\n| --- |\n" + "done".repeat(500);
	const bossFollowupsBefore = host.live.get(boss).followups.length;
	const done1 = await task({ action: "done", taskId: "t-1", result: trickyResult }, worker);
	const bossNotify = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const afterDoneLines = fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8").slice(0, -1).split("\n").length;
	const bossFollowupsAfter = host.live.get(boss).followups.length;
	const doneAgain = await task({ action: "done", taskId: "t-1", result: trickyResult }, worker);
	const doneDifferent = await task({ action: "done", taskId: "t-1", result: "different" }, worker);
	const afterRepeatLines = fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8").slice(0, -1).split("\n").length;
	const doneGet = await task({ action: "get", taskId: "t-1" }, worker);
	check("v2-task-done-idempotent: 非绑定现任 done（worker2/coordinator）→ not-assignee；原 assignee done ok→status done/result 精确/事件 done+delivery(done-notify)；coordinator 收到通知（含 t-1 与结果）；重复相同 done → idempotent no-op（不增事件、不再通知）；不同结果 → task-already-done 且结果不变；get 时间线含 done",
		wrongDone1.error?.code === "not-assignee" && wrongDone2.error?.code === "not-assignee"
			&& done1.ok === true && done1.idempotent === false && done1.task.status === "done" && done1.task.result === trickyResult && done1.notification.status === "delivered"
			&& done1.task.doneAt !== undefined && bossNotify.includes("任务完成 t-1") && bossNotify.includes("结果：完成") && host.live.get(boss).followups.length === bossFollowupsBefore + 1
			&& afterDoneLines === 6 && doneAgain.ok === true && doneAgain.idempotent === true && afterRepeatLines === afterDoneLines && host.live.get(boss).followups.length === bossFollowupsAfter
			&& doneDifferent.ok === false && doneDifferent.error.code === "task-already-done" && (await task({ action: "get", taskId: "t-1" }, worker)).task.result === trickyResult
			&& doneGet.events.some((e) => e.type === "done") && doneGet.events.at(-1).type === "delivery" && doneGet.events.at(-1).purpose === "done-notify");

	// role lock released after done: worker seat can change and change back
	const setAfterDone = await rt.core.setRole(team.id, "worker", newcomer, boss);
	const setBack = await rt.core.setRole(team.id, "worker", worker, boss);
	const done2 = await task({ action: "done", taskId: "t-2", result: "worker2 done" }, worker2);
	check("v2-task-done-releases-lock: t-1 done 后 worker 角色 setRole 放行（换到 newcomer 再换回）；t-2 done 成功并通知 coordinator（任务终态释放 inFlight 锁）",
		setAfterDone.ok !== false && setBack.ok !== false && done2.ok === true && done2.task.status === "done" && done2.notification.status === "delivered"
			&& (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker").current === worker);

	// concurrent start same role: one succeeds (t-3), other role-has-open-task; only one delivery
	const workerFollowupsBefore = host.live.get(worker).followups.length;
	const [raceStartA, raceStartB] = await Promise.all([
		task({ action: "start", role: "worker", brief: "race A" }),
		task({ action: "start", role: "worker", brief: "race B" }),
	]);
	const wins = [raceStartA, raceStartB].filter((r) => r.ok === true);
	const loses = [raceStartA, raceStartB].filter((r) => r.ok !== true);
	const afterRaceStart = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	check("v2-task-start-concurrent: 同角色并发两次 start → 仅一个成功（t-3，另一个 role-has-open-task）；只落账一条 start、只投递一次；open 任务仅 1 条",
		wins.length === 1 && wins[0].taskId === "t-3" && wins[0].status === "open" && loses.length === 1 && loses[0].error?.code === "role-has-open-task"
			&& host.live.get(worker).followups.length === workerFollowupsBefore + 1
			&& afterRaceStart.tasks.filter((t) => t.team === "ops" && t.assigneeRole === "worker" && t.status === "open").length === 1);
	const done3 = await task({ action: "done", taskId: "t-3", result: "race resolved" }, worker);
	const clearAfterRace = await rt.core.clearRole(team.id, "worker", boss);
	const restoreWorker = await rt.core.setRole(team.id, "worker", worker, boss);
	check("v2-task-done-lock-release-2: t-3 done 后 clearRole/setRole 放行（inFlight 钩子按任务 store 实时状态释放）",
		done3.ok === true && done3.task.status === "done" && clearAfterRace.ok !== false && restoreWorker.ok !== false
			&& (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker").current === worker);

	// start delivery failure -> recorded + system abandoned rollback, role released
	const badws = "s-badws";
	const badAgent = makeAgent(badws, "idle");
	badAgent.session.header.cwd = path.join(ROOT, "missing-ws-dir");
	host.live.set(badws, badAgent);
	host.addRecord(badws);
	await rt.core.setRole(team.id, "badws", badws, boss);
	const badFollow = badAgent.followups.length;
	const badStart = await task({ action: "start", role: "badws", brief: "will fail delivery" });
	const badState = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	const badTask = badState.tasks.find((t) => t.taskId === badStart.taskId);
	check("v2-task-start-delivery-failure: 任务书投递失败（目标 cwd 缺失 workspace-unavailable）→ start 返回 ok:false error delivery-failed；落账 start + delivery(refused) + 系统 abandon(delivery-failed)，任务 status=abandoned（不伪装失联、不计 done、不投递）；角色锁释放（clearRole badws 放行）",
		badStart.ok === false && badStart.error.code === "delivery-failed" && badStart.taskId === "t-4" && badStart.status === "abandoned" && badStart.delivery.status === "refused" && badStart.delivery.reason === "workspace-unavailable"
			&& badTask?.status === "abandoned" && badTask.abandonedBy === "system:delivery-failed" && badTask.abandonReason === "delivery-failed"
			&& badState.events.filter((e) => e.taskId === "t-4").map((e) => e.type).join(",") === "start,delivery,abandon"
			&& badAgent.followups.length === badFollow && (await rt.core.clearRole(team.id, "badws", boss)).ok !== false);

	// abandon: eligibility + flow
	const startAbandon = await task({ action: "start", role: "worker2", brief: "abandon flow" });
	const tid = startAbandon.taskId; // t-5
	const abandonByWorker = await task({ action: "abandon", taskId: tid }, worker);
	const abandonLive = await task({ action: "abandon", taskId: tid }, boss);
	host.live.delete(worker2);
	host.observe(worker2);
	const abandonColdReadable = await task({ action: "abandon", taskId: tid }, boss);
	host.observations.delete(worker2);
	const abandonMissing = await task({ action: "abandon", taskId: tid, reason: "会话丢失" }, boss);
	const getAbandoned = await task({ action: "get", taskId: tid }, boss);
	const doneAfterAbandon = await task({ action: "done", taskId: tid, result: "late" }, worker2);
	const clearAfterAbandon = await rt.core.clearRole(team.id, "worker2", boss);
	check("v2-task-abandon: 非 coordinator → not-coordinator；assignee live → abandon-not-eligible(assignee-live)；冷但 observeSession 可读 → 不合格(assignee-exists)；宿主核实缺失（agents.get 无 + observeSession NotFound）→ ok abandoned（不计 done、result 空、reason 记录、evidence 含 NotFound、事件 start,delivery,abandon）；get 可见；abandoned 后 done → task-abandoned；锁释放 clearRole 放行",
		abandonByWorker.error?.code === "not-coordinator" && abandonLive.error?.code === "abandon-not-eligible" && abandonLive.verification?.reason === "assignee-live"
			&& abandonColdReadable.error?.code === "abandon-not-eligible" && abandonColdReadable.verification?.reason === "assignee-exists"
			&& abandonMissing.ok === true && abandonMissing.status === "abandoned" && abandonMissing.task.status === "abandoned" && abandonMissing.task.result === undefined
			&& abandonMissing.task.abandonReason === "会话丢失" && abandonMissing.task.abandonEvidence.includes("SessionPersistenceNotFoundError") && abandonMissing.task.abandonedBy === boss
			&& getAbandoned.events.map((e) => e.type).join(",") === "start,delivery,abandon" && doneAfterAbandon.error?.code === "task-abandoned"
			&& clearAfterAbandon.ok !== false);

	const missingWs = path.join(ROOT, "missing-ws-for-abandon");
	const verifyLive = await verifyAssigneeUnavailable({ agents: { get: () => ({ id: "s-live", session: { header: { cwd: DEFAULT_CWD } } }) }, sessionQuery: {} }, "s-live");
	const verifyLiveBadWs = await verifyAssigneeUnavailable({ agents: { get: () => ({ id: "s-livebad", session: { header: { cwd: missingWs } } }) }, sessionQuery: {} }, "s-livebad");
	const verifyCold = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => ({ header: { cwd: DEFAULT_CWD }, [Symbol.dispose]() {} }) } }, "s-cold");
	const verifyColdBadWs = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => ({ header: { cwd: missingWs }, [Symbol.dispose]() {} }) } }, "s-coldbad");
	const verifyMissing = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { const error = new Error("not found"); error.name = "SessionPersistenceNotFoundError"; throw error; } } }, "s-missing");
	const verifyCorrupt = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { const error = new Error("corrupt"); error.name = "SessionPersistenceCorruptionError"; throw error; } } }, "s-corrupt");
	const verifyReadErr = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { throw Object.assign(new Error("io error"), { name: "Error" }); } } }, "s-readerr");
	const verifyNoHost = await verifyAssigneeUnavailable({ agents: {}, sessionQuery: {} }, "s-x");
	const verifyNullList = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => null } }, "s-x");
	const verifyObjList = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => ({ records: [] }) } }, "s-x");
	const verifyThrowList = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => { throw new Error("listSessions io error"); } } }, "s-x");
	const verifyArrMissing = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => [{ header: { id: "s-other" } }] } }, "s-x");
	const verifyArrHas = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => [{ header: { id: "s-x", cwd: DEFAULT_CWD } }] } }, "s-x");
	const verifyArrBadWs = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { listSessions: async () => [{ header: { id: "s-x", cwd: missingWs } }] } }, "s-x");
	check("v2-task-abandon-evidence-classification: 宿主核实分类——live 且 workspace 可用不合格(assignee-live)；live workspace 缺失 eligible(assignee-workspace-unavailable/workspace-unavailable)；冷可读且 workspace 可用不合格(assignee-exists)；冷可读 workspace 缺失 eligible(assignee-workspace-unavailable)；observeSession NotFound eligible(assignee-missing/session-not-found)、Corruption eligible(assignee-unrecoverable)、其它读取错误→cannot-verify（不合格）；listSessions 回退：真实数组不含 id→eligible missing、含 id 且 workspace 可用→exists、含 id 但 workspace 缺失→workspace-unavailable；listSessions 返回 null/非数组/抛错→cannot-verify；缺宿主能力 cannot-verify",
		verifyLive.eligible === false && verifyLive.reason === "assignee-live" && verifyCold.eligible === false && verifyCold.reason === "assignee-exists"
			&& verifyLiveBadWs.eligible === true && verifyLiveBadWs.reason === "assignee-workspace-unavailable" && verifyLiveBadWs.code === "workspace-unavailable"
			&& verifyColdBadWs.eligible === true && verifyColdBadWs.reason === "assignee-workspace-unavailable" && verifyColdBadWs.code === "workspace-unavailable"
			&& verifyMissing.eligible === true && verifyMissing.reason === "assignee-missing" && verifyMissing.code === "session-not-found"
			&& verifyCorrupt.eligible === true && verifyCorrupt.reason === "assignee-unrecoverable" && verifyCorrupt.code === "session-corrupt"
			&& verifyReadErr.eligible === false && verifyReadErr.reason === "cannot-verify"
			&& verifyNoHost.eligible === false && verifyNoHost.reason === "cannot-verify"
			&& verifyNullList.eligible === false && verifyNullList.reason === "cannot-verify"
			&& verifyObjList.eligible === false && verifyObjList.reason === "cannot-verify"
			&& verifyThrowList.eligible === false && verifyThrowList.reason === "cannot-verify"
			&& verifyArrMissing.eligible === true && verifyArrMissing.reason === "assignee-missing" && verifyArrMissing.code === "session-not-found"
			&& verifyArrHas.eligible === false && verifyArrHas.reason === "assignee-exists"
			&& verifyArrBadWs.eligible === true && verifyArrBadWs.reason === "assignee-workspace-unavailable" && verifyArrBadWs.code === "workspace-unavailable");

	// done vs abandon race: exactly one terminal event wins
	const startRace = await task({ action: "start", role: "racer", brief: "terminal race" });
	const racerRole = await rt.core.addRole(team.id, "extra-free", boss); // unrelated free role sanity
	const racerSession = "s-racer";
	host.live.set(racerSession, makeAgent(racerSession, "idle"));
	host.addRecord(racerSession);
	await rt.core.setRole(team.id, "racer", racerSession, boss);
	host.observe(racerSession); // readable cold is NOT eligible -> remove both live and observation for abandon eligibility
	const startRace2Host = host.live.get(racerSession).id;
	const doneRace = await task({ action: "start", role: "racer", brief: "actually start on racer" });
	// note: startRace failed because racer was vacant at that moment; racer now bound -> use doneRace (new t-N)
	const raceId = doneRace.taskId;
	host.live.delete(racerSession);
	host.observations.delete(racerSession);
	const [doneR, abandonR] = await Promise.all([
		task({ action: "done", taskId: raceId, result: "done wins?" }, racerSession),
		task({ action: "abandon", taskId: raceId, reason: "abandon wins?" }, boss),
	]);
	const afterRaceTerminal = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	const raceTask = afterRaceTerminal.tasks.find((t) => t.taskId === raceId);
	const terminalEvents = afterRaceTerminal.events.filter((e) => e.taskId === raceId && (e.type === "done" || e.type === "abandon"));
	const oneWon = (doneR.ok === true && abandonR.ok === false && ["task-already-done", "task-already-abandoned"].includes(abandonR.error?.code)) || (abandonR.ok === true && doneR.ok === false && doneR.error?.code === "task-abandoned");
	const raceClear = await rt.core.clearRole(team.id, "racer", boss).then(() => ({ ok: true }), (error) => ({ ok: false, code: error?.code }));
	check("v2-task-done-abandon-race: done 与原 assignee 的 abandon 核实并发（宿主无 live、observe NotFound）→ 锁内只有一个终态生效；文件仅 1 条终态事件（done 或 abandon），另一调用被明确拒绝（task-already-done / task-already-abandoned / task-abandoned），任务终态与胜者一致；racer 角色/团队锁释放",
		startRace.error?.code === "role-vacant" && startRace2Host === racerSession && doneRace.ok === true && doneRace.status === "open" && oneWon
			&& terminalEvents.length === 1 && raceTask.status === (doneR.ok === true ? "done" : "abandoned")
			&& raceClear.ok !== false);

	// inFlight hook fail-closed on corrupt task ledger + status tasksError
	const corruptTeam = await rt.core.createTeam({ name: "corruptteam", teamRoot: dir("corruptteam-root") }, boss);
	await rt.core.addRole(corruptTeam.id, "worker", boss);
	const ctSession = "s-ct";
	host.live.set(ctSession, makeAgent(ctSession, "idle"));
	host.addRecord(ctSession);
	await rt.core.setRole(corruptTeam.id, "worker", ctSession, boss);
	fs.writeFileSync(tasksV2FilePath(corruptTeam.teamRoot), "not-json-line\n");
	const corruptBlock = await coreFail(rt.core.setRole(corruptTeam.id, "worker", worker, boss));
	const corruptStatus = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "corruptteam" }, caller: boss, agents: host.agents });
	const corruptStatusText = formatStatusResult(corruptStatus);
	check("v2-task-inflight-corrupt-failclosed: tasks-v2.jsonl 损坏时 inFlightTasks 抛出 → core setRole 以 in-flight-check-failed 拒绝（fail-closed，不换人）；status 读取任务失败时在卡片中显示 tasksError（不崩溃）",
		corruptBlock.rejected === true && corruptBlock.code === "in-flight-check-failed"
			&& corruptStatus.ok === true && corruptStatus.teams[0].tasksError?.includes("tasks-v2-corrupt") && corruptStatusText.includes("任务读取失败") && corruptStatusText.includes("tasks-v2-corrupt")
			&& (await rt.core.getTeam(corruptTeam.id)).roles.find((r) => r.role === "worker").current === ctSession);
}

// ---------------------------------------------------------------------------
// 2b) setRole vs task.start race: task open must not let setRole replace the seat
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "s-boss", worker = "s-worker", newCold = "s-new-cold";
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	host.live.set(worker, makeAgent(worker, "idle")); host.addRecord(worker);
	host.addRecord(newCold);
	const team = await rt.core.createTeam({ name: "race", teamRoot: dir("race-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	// Pause setRole inside sessionExists -> sessionQuery.listSessions (after it
	// already passed the entry in-flight guard).
	const origList = host.sessionQuery.listSessions;
	const gate = Promise.withResolvers();
	const seen = Promise.withResolvers();
	host.sessionQuery.listSessions = async () => { seen.resolve(); await gate.promise; return origList(); };
	const pendingSet = rt.core.setRole(team.id, "worker", newCold, boss);
	await seen.promise;
	// While setRole is suspended, the real task.start(w) succeeds and records open.
	const startDuring = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "race", role: "worker", brief: "start while setRole suspended" }, caller: boss });
	let setError = null;
	gate.resolve();
	try { await pendingSet; } catch (error) { setError = error; }
	const afterRace = await rt.core.getTeam(team.id);
	const raceTask = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).tasks.find((t) => t.taskId === "t-1");
	check("v2-task-setrole-start-race: setRole 过入口 guard 后卡在 sessionExists→listSessions；期间真实 task.start(worker) 成功 open t-1（绑 s-worker）；放行后 setRole 因写前锁内复检 hasInFlight 以 in-flight-task 拒绝、零写：角色仍为 s-worker、任务仍 open 绑 s-worker（open 检查与角色写同一串行临界区语义，二者不可同时成功）",
		startDuring.ok === true && startDuring.status === "open" && raceTask?.status === "open" && raceTask.assigneeSessionId === worker
			&& setError?.code === "in-flight-task" && afterRace.roles.find((r) => r.role === "worker").current === worker);
}

// ---------------------------------------------------------------------------
// 2c) start delivery in flight while assignee calls done: keep done, no corrupt
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "e-boss", worker = "e-worker";
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	host.live.set(worker, makeAgent(worker, "idle")); host.addRecord(worker);
	const team = await rt.core.createTeam({ name: "early", teamRoot: dir("early-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const arrived = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const slowDelivery = {
		...rt.delivery,
		async ensureLive() { arrived.resolve(); await gate.promise; return { ok: false, reason: "resume-failed", detail: "injected delivery failure after done" }; },
	};
	const env = { core: rt.core, taskStore: rt.taskStore, agents: host.agents, sessionQuery: host.sessionQuery };
	const pendingStart = runTaskAction({ ...env, delivery: slowDelivery, args: { action: "start", team: "early", role: "worker", brief: "early done race" }, caller: boss });
	await arrived.promise;
	// The assignee learns taskId and calls done while start is still awaiting delivery.
	const earlyDone = await runTaskAction({ ...env, delivery: rt.delivery, args: { action: "done", team: "early", taskId: "t-1", result: "done before delivery" }, caller: worker });
	gate.resolve();
	const earlyStart = await pendingStart;
	const state = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	const t1 = state.tasks.find((t) => t.taskId === "t-1");
	check("v2-task-start-done-race: start 在 ensureLive 等待期间 assignee 对 open 的 t-1 done 成功；之后投递 refused：只记录 delivery(assign) refused，不再追加系统 abandon（终态保持 done），start 返回 ok:true/status done/task done/delivery refused（不报 tasks-v2-corrupt）；文件合法（恰 1 条 done 终态事件）、result 正确、clearRole 放行",
		earlyDone.ok === true && earlyDone.task.status === "done" && earlyStart.ok === true && earlyStart.status === "done" && earlyStart.delivery.status === "refused"
			&& earlyStart.task?.status === "done" && earlyStart.error === undefined && t1?.status === "done" && t1.result === "done before delivery"
			&& state.events.filter((e) => e.taskId === "t-1" && (e.type === "done" || e.type === "abandon")).length === 1
			&& state.events.some((e) => e.taskId === "t-1" && e.type === "delivery" && e.purpose === "assign" && e.outcome === "refused")
			&& (await rt.core.clearRole(team.id, "worker", boss)).ok !== false);
}

// ---------------------------------------------------------------------------
// 2c2) start suspended in ensureLive while coordinator abandons (no-delivery-record):
//      after ensureLive resolves, start must re-check task state under the lock,
//      NOT enqueue/wake the target, record delivery(assign) refused(task-abandoned)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "x-boss", worker = "x-worker";
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	const workerAgent = makeAgent(worker, "idle");
	host.live.set(worker, workerAgent); host.addRecord(worker);
	const team = await rt.core.createTeam({ name: "window", teamRoot: dir("window-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const arrived = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const slowDelivery = {
		...rt.delivery,
		async ensureLive(id, opts) {
			const live = await rt.delivery.ensureLive(id, opts);
			arrived.resolve();
			await gate.promise;
			return live;
		},
	};
	const env = { core: rt.core, taskStore: rt.taskStore, agents: host.agents, sessionQuery: host.sessionQuery };
	const pendingStart = runTaskAction({ ...env, delivery: slowDelivery, args: { action: "start", team: "window", role: "worker", brief: "abandon window brief" }, caller: boss });
	await arrived.promise;
	// While start is suspended in ensureLive, coordinator abandons the open task
	// (no successful delivery(assign, delivered) record exists yet -> eligible).
	const duringAbandon = await runTaskAction({ ...env, delivery: rt.delivery, args: { action: "abandon", team: "window", taskId: "t-1" }, caller: boss });
	gate.resolve();
	const windowStart = await pendingStart;
	const state = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8"));
	const t1 = state.tasks.find((t) => t.taskId === "t-1");
	const queuedCount = workerAgent.followups.length + workerAgent.steers.length;
	const assignDeliveries = state.events.filter((e) => e.taskId === "t-1" && e.type === "delivery" && e.purpose === "assign");
	const terminalCount = state.events.filter((e) => e.taskId === "t-1" && (e.type === "done" || e.type === "abandon")).length;
	const freeAfter = await rt.core.clearRole(team.id, "worker", boss);
	// Delivery-layer pre-enqueue callback: refusal must not touch the agent.
	const probeAgent = makeAgent("probe-agent", "idle");
	const probe = rt.delivery.enqueue(probeAgent, {
		senderId: boss, text: "never delivered", kind: "team", teamName: "window", fromRole: "coordinator",
		beforeEnqueue: () => ({ allow: false, reason: "probe-refused", detail: "pre-enqueue refused" }),
	});
	check("v2-task-start-abandon-window: start 卡在 ensureLive 时 coordinator 按 no-delivery-record 成功 abandon；放行后 start 在任务锁内重读状态发现已 abandoned → 不入队、不唤醒（worker followup/steer 计数 0）、记录 delivery(assign) refused(task-abandoned)；start 返回 ok:false task-abandoned/status abandoned/task abandoned；无 delivered 记录、恰 1 条 abandon 终态、clearRole 放行；delivery 层 beforeEnqueue 拒绝时不触碰 agent",
		duringAbandon.ok === true && duringAbandon.status === "abandoned" && duringAbandon.verification?.reason === "no-delivery-record"
			&& windowStart.ok === false && windowStart.error?.code === "task-abandoned" && windowStart.status === "abandoned" && windowStart.task?.status === "abandoned"
			&& windowStart.delivery?.status === "refused" && windowStart.delivery?.reason === "task-abandoned"
			&& queuedCount === 0 && t1?.status === "abandoned" && terminalCount === 1
			&& (t1.deliveries ?? []).every((entry) => entry.outcome !== "delivered")
			&& assignDeliveries.length === 1 && assignDeliveries[0].outcome === "refused" && assignDeliveries[0].reason === "task-abandoned"
			&& freeAfter.ok !== false
			&& probe.status === "refused" && probe.reason === "probe-refused" && probeAgent.followups.length === 0 && probeAgent.steers.length === 0);
}

// ---------------------------------------------------------------------------
// 2d) abandon without any successful delivery(assign, delivered) record:
//     coordinator may abandon directly to release the role lock (residual open task)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "r-boss", worker = "r-worker";
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	host.live.set(worker, makeAgent(worker, "idle")); host.addRecord(worker);
	const team = await rt.core.createTeam({ name: "residual", teamRoot: dir("residual-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	// Simulate start's second update having failed/crashed: only the start event exists.
	let taskId;
	await rt.taskStore.update(team.teamRoot, (ctx) => {
		taskId = `t-${ctx.state.nextTaskNumber}`;
		ctx.emit({ type: "start", taskId, teamId: team.id, team: "residual", assigneeRole: "worker", assigneeSessionId: worker, startedAt: ctx.nowIso(), brief: "crash residual" });
	});
	let lockErr = null;
	try { await rt.core.clearRole(team.id, "worker", boss); } catch (error) { lockErr = error; }
	const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const residualAbandon = await runTaskAction({ ...env, args: { action: "abandon", team: "residual", taskId }, caller: boss });
	const residualTask = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).tasks.find((t) => t.taskId === taskId);
	const freeAfter = await rt.core.clearRole(team.id, "worker", boss);
	check("v2-task-abandon-no-delivery-record: 残留 open 任务（仅 start 事件、无成功 delivery(assign,delivered) 记录；start 第二次 update 失败/崩溃残留）即使 assignee live 且 workspace 可用，也允许 coordinator 直接 abandon：verification.reason=no-delivery-record / code=delivery-unknown；task abandoned、abandonReason=no-delivery-record、evidence 说明投递未知、result 空、deliveries 空；此前 open 时 clearRole in-flight-task、abandon 后放行",
		lockErr?.code === "in-flight-task" && residualAbandon.ok === true && residualAbandon.status === "abandoned"
			&& residualAbandon.verification?.reason === "no-delivery-record" && residualAbandon.verification?.code === "delivery-unknown"
			&& residualTask?.status === "abandoned" && residualTask.abandonReason === "no-delivery-record" && residualTask.abandonEvidence.includes("无成功 delivery") && residualTask.result === undefined && residualTask.deliveries.length === 0
			&& freeAfter.ok !== false && (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker").current === null);
}

// ---------------------------------------------------------------------------
// 2e) workspace unavailable abandon eligibility: live + cold (observe readable, cwd gone)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "w-boss", liveBad = "s-livebad", coldBad = "s-coldbad";
	const liveWs = dir("ws-live-ok"), coldWs = dir("ws-cold-ok");
	const liveAgent = makeAgent(liveBad, "idle"); liveAgent.session.header.cwd = liveWs;
	host.live.set(liveBad, liveAgent); host.addRecord(liveBad);
	const coldAgent = makeAgent(coldBad, "idle"); coldAgent.session.header.cwd = coldWs;
	host.live.set(coldBad, coldAgent); host.addRecord(coldBad);
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	const team = await rt.core.createTeam({ name: "workspace", teamRoot: dir("workspace-root") }, boss);
	for (const role of ["livebad", "coldbad"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "livebad", liveBad, boss);
	await rt.core.setRole(team.id, "coldbad", coldBad, boss);
	const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const sLive = await runTaskAction({ ...env, args: { action: "start", team: "workspace", role: "livebad", brief: "live ws task" }, caller: boss });
	const sCold = await runTaskAction({ ...env, args: { action: "start", team: "workspace", role: "coldbad", brief: "cold ws task" }, caller: boss });
	// Workspaces disappear (rename only, no deletion); cold target becomes non-live
	// but observeSession is still readable with the now-missing header.cwd.
	fs.renameSync(liveWs, `${liveWs}-moved`);
	host.live.delete(coldBad);
	fs.renameSync(coldWs, `${coldWs}-moved`);
	host.observe(coldBad, {}, { cwd: coldWs });
	const abLive = await runTaskAction({ ...env, args: { action: "abandon", team: "workspace", taskId: sLive.taskId }, caller: boss });
	const abCold = await runTaskAction({ ...env, args: { action: "abandon", team: "workspace", taskId: sCold.taskId }, caller: boss });
	const clearLive = await rt.core.clearRole(team.id, "livebad", boss);
	const clearCold = await rt.core.clearRole(team.id, "coldbad", boss);
	check("v2-task-abandon-workspace-unavailable: live 任务与冷任务在 workspace 目录缺失（rename）后由 coordinator abandon：live 且 workspace 缺失→eligible assignee-workspace-unavailable/workspace-unavailable；冷但 observeSession 可读且 header.cwd 缺失→eligible assignee-workspace-unavailable；均 abandoned 不计 done、evidence 含工作区不可用；clearRole 放行",
		sLive.ok === true && sCold.ok === true && abLive.ok === true && abLive.verification?.reason === "assignee-workspace-unavailable" && abLive.verification?.code === "workspace-unavailable" && abLive.task?.status === "abandoned"
			&& abCold.ok === true && abCold.verification?.reason === "assignee-workspace-unavailable" && abCold.verification?.code === "workspace-unavailable" && abCold.task?.status === "abandoned"
			&& abLive.task.abandonEvidence.includes("工作区不可用") && abCold.task.abandonEvidence.includes("工作区不可用")
			&& clearLive.ok !== false && clearCold.ok !== false);
}

// ---------------------------------------------------------------------------
// 3) handoff (AGC): template, submit six hard-section validation / header facts / notes,
//    version, deliver bind/notify (核验提示), read ack/permissions, tamper fail-closed
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "s-boss", oldMember = "s-old", newMember = "s-new", other = "s-other", badNew = "s-badnew";
	const stale = "s-stale", replacement = "s-replace";
	for (const id of [boss, oldMember, newMember, other, badNew, stale, replacement]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.live.get(badNew).session.header.cwd = path.join(ROOT, "missing-badnew-ws");
	const team = await rt.core.createTeam({ name: "hand", teamRoot: dir("hand-root") }, boss);
	for (const role of ["old", "new", "other", "badnew", "vacant-role", "stale"]) await rt.core.addRole(team.id, role, boss);
	// Give role "old" a previous incumbent (other) so the plugin-generated Previous fact is exercised.
	await rt.core.setRole(team.id, "old", other, boss);
	await rt.core.setRole(team.id, "old", oldMember, boss);
	await rt.core.setRole(team.id, "new", newMember, boss);
	await rt.core.setRole(team.id, "other", other, boss);
	await rt.core.setRole(team.id, "badnew", badNew, boss);
	await rt.core.setRole(team.id, "stale", stale, boss);
	const legacyHandoff = path.join(team.teamRoot, "handoff-old-legacy.md");
	fs.writeFileSync(legacyHandoff, "old handoff sentinel\n");
	const handoff = (args, who = boss, extra = {}) => runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: extra.delivery ?? rt.delivery, args: { team: "hand", ...args }, caller: who });
	const taskEnv = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const agc = (title, extra = []) => [
		`# Handoff ${title}`,
		"## Changed", "改了什么",
		"## Verified", "已验证：tests 31/31",
		"## Not verified", "未验证：跨平台",
		"## Open questions", "问题：无",
		"## Repository", "repo D:\\Dev_Root\\dsh-team-agency-flash @ feat/0.10.2",
		"## Next action", "下一步：交接下一项",
		...extra,
	].join("\n");
	const v1 = agc("v1", ["## Notes", "作者说明 v1"]);
	const v2 = agc("v2", ["补充：换行与 | 分隔符 --- 安全"]);
	const v3 = agc("v3", ["第三版"]);
	const hardOnly = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const lowerMixed = ["## changed", "c", "## VERIFIED", "v", "## not verified", "n", "## open questions", "o", "## repository", "r", "## next action", "a"].join("\n");
	const oldStyle = ["## mission", "m", "## in-flight", "i", "## commitments", "c", "## unknowns", "u", "## task-and-goal", "t"].join("\n");

	// an open task exists while the first submit happens -> header facts must include it
	const openTask = await runTaskAction({ ...taskEnv, args: { action: "start", team: "hand", role: "old", brief: "handoff header open task" }, caller: boss });

	// validations (zero write)
	const wrongIncumbent = await handoff({ action: "submit", role: "old", content: v1 }, newMember);
	const missingSections = await handoff({ action: "submit", role: "old", content: "## Changed\n只有改动\n## Verified\n已验证" }, oldMember);
	const emptySections = await handoff({ action: "submit", role: "old", content: "## Changed\n<!-- only comment -->\n## Verified\n\n## Not verified\nn\n## Open questions\no\n## Repository\nr\n## Next action\na" }, oldMember);
	const oldStyleOnly = await handoff({ action: "submit", role: "old", content: oldStyle }, oldMember);
	const parsedHardOnly = parseHandoffSections(hardOnly);
	const parsedLower = parseHandoffSections(lowerMixed);
	const parsedComments = parseHandoffSections("## Changed\n<!-- x -->\nc\n## Verified\nv\n## Not verified\n<!-- y -->\nn\n## Open questions\no\n## Repository\nr\n## Next action\na\n## Notes\n<!-- only comment -->");
	check("v2-handoff-agc-submit-validation: 非该角色现任 submit → not-role-incumbent；缺 AGC 硬节 → invalid-handoff（列出缺失，旧 mission 五节已不再接受）；硬节仅注释/空 → invalid-handoff（列出空节）；违规均不创建 handoff 日志/内容/模板；AGC 六节齐全（大小写不敏感）、Notes 可省略 → 解析 ok；注释不算内容", 
		wrongIncumbent.error?.code === "not-role-incumbent" && missingSections.error?.code === "invalid-handoff" && missingSections.missing?.includes("Open questions") && missingSections.missing?.includes("Next action")
			&& emptySections.error?.code === "invalid-handoff" && emptySections.empty?.includes("Changed") && emptySections.empty?.includes("Verified")
			&& oldStyleOnly.error?.code === "invalid-handoff" && oldStyleOnly.missing?.length === 6
			&& !fs.existsSync(handoffLogFile(team.teamRoot)) && !fs.existsSync(handoffTemplatePath(team.teamRoot))
			&& parsedHardOnly.ok === true && parsedHardOnly.softPresent.length === 0 && parsedLower.ok === true
			&& parsedComments.ok === true && parsedComments.softPresent.length === 0
			&& HANDOFF_HARD_SECTIONS.length === 6 && JSON.stringify(HANDOFF_HARD_SECTIONS) === JSON.stringify(["Changed", "Verified", "Not verified", "Open questions", "Repository", "Next action"])
			&& JSON.stringify(HANDOFF_SOFT_SECTIONS) === JSON.stringify(["Notes"]));

	const s1 = await handoff({ action: "submit", role: "old", content: v1, notes: "可选作者备注" }, oldMember);
	const template = fs.readFileSync(handoffTemplatePath(team.teamRoot), "utf8");
	const v1File = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const stored1 = fs.readFileSync(v1File, "utf8");
	check("v2-handoff-agc-submit: 角色现任提交 AGC 六节 + 可选 notes → ok true、h-1 v1；模板已创建（含 AGC 六节与 Notes、标记 agc-v1、不含旧 mission 硬节）；存储文档 = 插件生成头部事实（team/id/role/Previous/Current/时间/version/open tasks=t-1）+ 作者正文 + Notes 备注；digest=sha256(存储全文)；旧 handoff-*.md 未改", 
		s1.ok === true && s1.handoffId === "h-1" && s1.version === 1 && s1.templateStatus === "created"
			&& template.includes(HANDOFF_TEMPLATE_MARKER) && HANDOFF_HARD_SECTIONS.every((name) => template.includes(`## ${name}`)) && template.includes("## Notes") && !template.includes("## mission")
			&& stored1.includes("<!-- 头部事实由插件生成") && stored1.includes("# Handoff h-1 · v1") && stored1.includes(`- Team: hand（id ${team.id}）`) && stored1.includes("- Role: old")
			&& s1.facts?.previous?.startsWith(`${other}（任期至 `) && stored1.includes(`- Previous: ${other}（任期至 `) && stored1.includes(`- Current (author): ${oldMember}`) && stored1.includes(`- Submitted at: ${s1.submittedAt}`) && stored1.includes("- Version: 1")
			&& s1.facts?.openTasks?.length === 1 && s1.facts.openTasks[0].taskId === openTask.taskId && s1.facts.openTasks[0].assigneeRole === "old" && stored1.includes(`- Open tasks: ${openTask.taskId} old（${oldMember}）since `)
			&& stored1.includes(v1) && stored1.includes("## Notes\n可选作者备注") && s1.digest === sha256(stored1) && s1.digest !== sha256(v1)
			&& fs.readFileSync(v1File, "utf8") === stored1 && fs.readFileSync(legacyHandoff, "utf8") === "old handoff sentinel\n"
			&& parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.length === 1);

	// close the open task so later headers show no open tasks
	const doneTask = await runTaskAction({ ...taskEnv, args: { action: "done", team: "hand", taskId: openTask.taskId, result: "done before next handoff" }, caller: oldMember });
	const sOther = await handoff({ action: "submit", role: "other", content: hardOnly }, other);
	const s2 = await handoff({ action: "submit", role: "old", content: v2 }, oldMember);
	const stateAfterV2 = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const v2Stored = fs.readFileSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md"), "utf8");
	check("v2-handoff-agc-version: 仅硬节 submit by other → h-2 v1 ok（模板状态 current；无前任 → Previous 为（无））；同一 team/role 再 submit v2 → h-1 version=2、新 digest=sha256(新存储文档)、头部 open tasks 为（无）、Previous 来自 roster 前任 other（任期至 ISO）；保留 v1 内容文件；元数据记录两版 submit；h-1/h-2 连续", 
		doneTask.ok === true && sOther.ok === true && sOther.handoffId === "h-2" && sOther.version === 1 && sOther.softPresent.length === 0 && sOther.templateStatus === "current" && sOther.facts?.previous === null
			&& s2.ok === true && s2.handoffId === "h-1" && s2.version === 2 && s2.digest === sha256(v2Stored) && s2.digest !== s1.digest
			&& v2Stored.includes("# Handoff h-1 · v2") && v2Stored.includes("- Open tasks: （无）") && v2Stored.includes(`- Previous: ${other}（任期至 `) && v2Stored.includes(v2) && !v2Stored.includes("可选作者备注")
			&& fs.existsSync(v1File) && fs.readFileSync(v1File, "utf8") === stored1
			&& stateAfterV2.handoffs.find((h) => h.handoffId === "h-1").latestVersion === 2 && stateAfterV2.handoffs.find((h) => h.handoffId === "h-1").versions.length === 2
			&& stateAfterV2.handoffs.map((h) => h.handoffId).join(",") === "h-1,h-2");

	// deliver validations
	const notCoordDeliver = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "new" }, oldMember);
	const missingHandoff = await handoff({ action: "deliver", handoffId: "h-99", targetRole: "new" }, boss);
	const ghostTarget = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "ghost" }, boss);
	const vacantTarget = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "vacant-role" }, boss);
	const outsiderTarget = await handoff({ action: "deliver", handoffId: "h-1", targetSessionId: "s-outsider" }, boss);
	const inconsistentTarget = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "new", targetSessionId: other }, boss);
	const noTarget = await handoff({ action: "deliver", handoffId: "h-1" }, boss);
	check("v2-handoff-deliver-validation: 非 coordinator → not-coordinator；handoffId 不存在 handoff-not-found；targetRole 不存在 role-not-found / 空缺 role-vacant；targetSessionId 非成员 target-not-member；targetRole 与 targetSessionId 不一致/都缺 → invalid-args；均不产生 deliver 事件/通知",
		notCoordDeliver.error?.code === "not-coordinator" && missingHandoff.error?.code === "handoff-not-found" && ghostTarget.error?.code === "role-not-found" && vacantTarget.error?.code === "role-vacant"
			&& outsiderTarget.error?.code === "target-not-member" && inconsistentTarget.error?.code === "invalid-args" && noTarget.error?.code === "invalid-args"
			&& parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "deliver").length === 0);

	const followupsBeforeDeliver = host.live.get(newMember).followups.length;
	const d1 = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "new" }, boss);
	const noticeMsg = host.live.get(newMember).followups.at(-1)?.content?.[0]?.text ?? "";
	check("v2-handoff-deliver: coordinator deliver h-1 targetRole new → ok true、绑定最新版本 version=2、targetSessionId=s-new、targetRole=new；delivery 通知 s-new（followup；正文含 handoff h-1、v2、团队 hand、请调用 team_agency_handoff action=read、对照 Repository 与任务记录核验，发现不一致先报告、软门）；日志追加 deliver(outcome=delivered)", 
		d1.ok === true && d1.action === "deliver" && d1.handoffId === "h-1" && d1.version === 2 && d1.targetRole === "new" && d1.targetSessionId === newMember && d1.notification.status === "delivered"
			&& host.live.get(newMember).followups.length === followupsBeforeDeliver + 1 && noticeMsg.includes("handoff h-1") && noticeMsg.includes("v2") && noticeMsg.includes("团队 hand") && noticeMsg.includes("team_agency_handoff action=read") && noticeMsg.includes("软门")
			&& noticeMsg.includes("对照 Repository 与任务记录核验，发现不一致先报告")
			&& parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.at(-1).type === "deliver");

	// deliver via targetSessionId only (h-2 -> other)
	const d2 = await handoff({ action: "deliver", handoffId: "h-2", targetSessionId: other }, boss);
	check("v2-handoff-deliver-by-session: deliver 用 targetSessionId 指定现任成员 s-other → 解析出 targetRole=other 绑定 h-2 v1 并通知该会话", 
		d2.ok === true && d2.targetRole === "other" && d2.targetSessionId === other && d2.version === 1 && d2.notification.status === "delivered"
			&& host.live.get(other).followups.at(-1)?.content?.[0]?.text?.includes("handoff h-2") === true);

	// read permissions: only bound target
	const readByCoordinator = await handoff({ action: "read", handoffId: "h-1" }, boss);
	const readByOldAuthor = await handoff({ action: "read", handoffId: "h-1" }, oldMember);
	const readByOtherNotBound = await handoff({ action: "read", handoffId: "h-1" }, other);
	const readByOtherOwn = await handoff({ action: "read", handoffId: "h-2" }, other);
	check("v2-handoff-read-permission: read h-1 非绑定目标——coordinator/原作者/被绑定到其它 handoff 的成员均 forbidden（coordinator 不可读除非自身为绑定目标）；other 可读自己绑定的 h-2 v1（完整文档含头部事实 + 正文，sha256 一致）", 
		readByCoordinator.error?.code === "forbidden" && readByOldAuthor.error?.code === "forbidden" && readByOtherNotBound.error?.code === "forbidden"
			&& readByOtherOwn.ok === true && readByOtherOwn.version === 1 && readByOtherOwn.content.includes(hardOnly) && readByOtherOwn.content.includes("- Role: other") && readByOtherOwn.metadata.digest === sha256(readByOtherOwn.content)
			&& readByOtherOwn.ack.version === 1);

	const read1 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const read2 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const logAfterReads = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const h1Reads = logAfterReads.events.filter((e) => e.type === "read" && e.handoffId === "h-1" && e.readerSessionId === newMember);
	const readText = formatHandoffResult(read1);
	check("v2-handoff-read-ack: 绑定目标 s-new read h-1 → ok、content=完整存储文档（头部事实 + v2 正文，含“头部事实由插件生成”与 agc 六节）、metadata version=2/digest=sha256(content)/author/role/targetSessionId/targetRole=binding；记录 ack（version=2、reader=s-new、ackedAt ISO）；再次 read 再记 ack（2 条 read）；文本含文档、元数据与软门 ack 说明", 
		read1.ok === true && read1.handoffId === "h-1" && read1.version === 2 && read1.content === v2Stored && read1.content.includes("头部事实由插件生成") && read1.content.includes("## Not verified") && read1.content.includes("## Next action")
			&& read1.metadata.version === 2 && read1.metadata.digest === sha256(v2Stored) && read1.metadata.authorSessionId === oldMember
			&& read1.metadata.targetSessionId === newMember && read1.metadata.targetRole === "new" && read1.metadata.deliveredBy === boss
			&& read1.ack.version === 2 && read1.ack.readerSessionId === newMember && !Number.isNaN(Date.parse(read1.ack.ackedAt))
			&& read2.ok === true && read2.ack.version === 2 && h1Reads.length === 2 && readText.includes(read1.content) && readText.includes(`version=v${2}`) && readText.includes("软门"));

	// bound version + resubmit v3
	const s3 = await handoff({ action: "submit", role: "old", content: v3 }, oldMember);
	const v3Stored = fs.readFileSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v3.md"), "utf8");
	const readBoundV2 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const d3 = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "new" }, boss);
	const readBoundV3 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	check("v2-handoff-bound-version: 重新 submit v3（h-1 version=3）后未重新 deliver：目标仍绑定 v2 → read 返回 v2 完整文档/ack version=2；再次 deliver 后 read 返回 v3 完整文档/ack version=3；旧版本文件均保留", 
		s3.ok === true && s3.handoffId === "h-1" && s3.version === 3 && s3.digest === sha256(v3Stored) && v3Stored.includes("# Handoff h-1 · v3") && v3Stored.includes("- Open tasks: （无）")
			&& readBoundV2.ok === true && readBoundV2.version === 2 && readBoundV2.content === v2Stored && readBoundV2.ack.version === 2
			&& d3.ok === true && d3.version === 3 && readBoundV3.ok === true && readBoundV3.version === 3 && readBoundV3.content === v3Stored && readBoundV3.ack.version === 3
			&& fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md")) && fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md")) && fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v3.md")));

	// deliver identity invalid during delivery: target swapped inside ensureLive ->
	// target-changed refusal with ZERO binding written; neither old nor new target can read.
	const deliverEventsBeforeStale = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "deliver").length;
	const staleDelivery = {
		...rt.delivery,
		async ensureLive(id) {
			if (id === stale) await rt.core.setRole(team.id, "stale", replacement, boss);
			return { ok: true, agent: makeAgent(id, "idle"), resumed: false };
		},
	};
	const staleDeliver = await runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: staleDelivery, args: { team: "hand", action: "deliver", handoffId: "h-1", targetRole: "stale" }, caller: boss });
	const stateAfterStale = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const staleBindings = stateAfterStale.handoffs.find((h) => h.handoffId === "h-1").deliveries.filter((d) => d.targetSessionId === stale || d.targetSessionId === replacement);
	const readStale = await handoff({ action: "read", handoffId: "h-1" }, stale);
	const readReplacement = await handoff({ action: "read", handoffId: "h-1" }, replacement);
	check("v2-handoff-deliver-identity-invalid: deliver 期间目标 stale 被换下（ensureLive 内 setRole → s-replace）→ 最终 target-changed 拒绝、零 binding 写入（deliver 事件数不变、无 s-stale/s-replace 绑定）；失位者与替换者均不可 read（forbidden），不泄露正文", 
		staleDeliver.ok === false && staleDeliver.error.code === "target-changed"
			&& stateAfterStale.events.filter((e) => e.type === "deliver").length === deliverEventsBeforeStale && staleBindings.length === 0
			&& readStale.ok === false && readStale.error.code === "forbidden" && readStale.content === undefined
			&& readReplacement.ok === false && readReplacement.error.code === "forbidden" && readReplacement.content === undefined);

	// read revalidation: a bound target removed from the role can no longer read.
	const readEventsBeforeRevoke = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "read" && e.handoffId === "h-2" && e.readerSessionId === other).length;
	const revokeOther = await rt.core.clearRole(team.id, "other", boss);
	const readAfterRevoke = await handoff({ action: "read", handoffId: "h-2" }, other);
	const readEventsAfterRevoke = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "read" && e.handoffId === "h-2" && e.readerSessionId === other).length;
	check("v2-handoff-read-revalidation: deliver 后绑定目标被撤下（clearRole other）→ read 以 target-changed 拒绝、不返回正文、不追加 ack（read 事件数不变）；绑定记录保留但已失效（软门不放行失位者）", 
		revokeOther.ok !== false && readAfterRevoke.ok === false && readAfterRevoke.error.code === "target-changed" && readAfterRevoke.content === undefined
			&& readEventsAfterRevoke === readEventsBeforeRevoke);

	// notification failure: binding still recorded, deliver returns ok:false delivery-failed; target can still read
	const badDeliver = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "badnew" }, boss);
	const badState = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const badBind = badState.handoffs.find((h) => h.handoffId === "h-1").deliveries.at(-1);
	const badRead = await handoff({ action: "read", handoffId: "h-1" }, badNew);
	check("v2-handoff-deliver-notify-failure: deliver 到 cwd 缺失目标 → 通知 refused workspace-unavailable，返回 ok:false delivery-failed，但绑定已记录（deliver 事件 outcome=refused、版本/目标保留）；目标仍为绑定目标可 read（得绑定 v3 完整文档并记 ack）", 
		badDeliver.ok === false && badDeliver.error.code === "delivery-failed" && badDeliver.outcome === "refused" && badDeliver.version === 3 && badDeliver.targetSessionId === badNew
			&& badBind?.outcome === "refused" && badBind.reason === "workspace-unavailable" && badRead.ok === true && badRead.version === 3 && badRead.content === v3Stored);

	// tampered content fails closed (no new ack)
	const v3Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v3.md");
	fs.appendFileSync(v3Path, "\nTAMPERED");
	const readCountBefore = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "read").length;
	const tampered = await handoff({ action: "read", handoffId: "h-1" }, badNew);
	const readCountAfter = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.filter((e) => e.type === "read").length;
	check("v2-handoff-tamper-failclosed: 内容文件被篡改（与元数据 sha256 不符）→ read 失败 handoff-corrupt，fail-closed 不返回内容、不追加 ack 事件；旧 legacy handoff-*.md 仍未被触碰", 
		tampered.ok === false && tampered.error.code === "handoff-corrupt" && readCountAfter === readCountBefore && fs.readFileSync(legacyHandoff, "utf8") === "old handoff sentinel\n");

	const badLog = [
		(() => { try { parseHandoffEvents("{\"seq\":1}\n"); return "resolved"; } catch (e) { return e?.code; } })(),
		(() => { const raw = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"); try { parseHandoffEvents(raw.slice(0, -1)); return "resolved"; } catch (e) { return e?.code; } })(),
		(() => { try { parseHandoffEvents("not-json\n"); return "resolved"; } catch (e) { return e?.code; } })(),
	];
	check("v2-handoff-store-corrupt: handoff-v2.jsonl 缺字段/缺末尾换行/非法 JSON 均以 handoff-corrupt fail-closed 拒绝解析", badLog.every((code) => code === "handoff-corrupt"));
}

// ---------------------------------------------------------------------------
// 3b) AGC template policy: upgrade exact built-in 2b template; never overwrite custom content
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "t-boss", worker1 = "t-worker1", worker2 = "t-worker2";
	for (const id of [boss, worker1, worker2]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const agcContent = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const env = () => ({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery });
	// (a) old built-in template -> upgraded in place to AGC
	const teamOld = await rt.core.createTeam({ name: "tplold", teamRoot: dir("tpl-old-root") }, boss);
	await rt.core.addRole(teamOld.id, "worker", boss);
	await rt.core.setRole(teamOld.id, "worker", worker1, boss);
	fs.mkdirSync(path.dirname(handoffTemplatePath(teamOld.teamRoot)), { recursive: true });
	fs.writeFileSync(handoffTemplatePath(teamOld.teamRoot), legacyHandoffTemplateText());
	const sOld = await runHandoffAction({ ...env(), args: { team: "tplold", action: "submit", role: "worker", content: agcContent }, caller: worker1 });
	const upgraded = fs.readFileSync(handoffTemplatePath(teamOld.teamRoot), "utf8");
	// (b) custom template -> kept verbatim, reported, submit still validates AGC
	const teamCustom = await rt.core.createTeam({ name: "tplcustom", teamRoot: dir("tpl-custom-root") }, boss);
	await rt.core.addRole(teamCustom.id, "worker", boss);
	await rt.core.setRole(teamCustom.id, "worker", worker2, boss);
	fs.mkdirSync(path.dirname(handoffTemplatePath(teamCustom.teamRoot)), { recursive: true });
	const customText = "# My own handoff notes\n\nKeep this custom content verbatim.\n";
	fs.writeFileSync(handoffTemplatePath(teamCustom.teamRoot), customText);
	const sCustom = await runHandoffAction({ ...env(), args: { team: "tplcustom", action: "submit", role: "worker", content: agcContent }, caller: worker2 });
	check("v2-handoff-template-upgrade: 已有 teamRoot 的旧内置 2b 模板 → submit 时原地升级为 AGC 模板（templateStatus=upgraded、templateUpdated=true、含 agc-v1 标记与六节、不再含旧 mission 硬节）；自定义/已修改的非模板内容 → 不覆盖（templateStatus=custom-kept、文件逐字保留、warning 明示、submit 仍成功）", 
		sOld.ok === true && sOld.templateStatus === "upgraded" && sOld.templateUpdated === true && sOld.digest === sha256(fs.readFileSync(path.join(handoffDir(teamOld.teamRoot), "handoff-h-1-v1.md"), "utf8"))
			&& upgraded === handoffTemplateText() && upgraded.includes(HANDOFF_TEMPLATE_MARKER) && HANDOFF_HARD_SECTIONS.every((name) => upgraded.includes(`## ${name}`)) && !upgraded.includes("## mission")
			&& sCustom.ok === true && sCustom.templateStatus === "custom-kept" && sCustom.templateUpdated === false && typeof sCustom.warning === "string" && sCustom.warning.includes("未覆盖")
			&& fs.readFileSync(handoffTemplatePath(teamCustom.teamRoot), "utf8") === customText);
}

// ---------------------------------------------------------------------------
// 3c) stale submit facts: roster/tasks re-read INSIDE the submit lock; role lost -> reject zero write
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "st-boss", author = "st-author", replacement = "st-replace", helper = "st-helper";
	for (const id of [boss, author, replacement, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "stalehand", teamRoot: dir("stalehand-root") }, boss);
	await rt.core.addRole(team.id, "old", boss);
	await rt.core.addRole(team.id, "helper", boss);
	await rt.core.setRole(team.id, "old", author, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	const handoff = (args, who = boss) => runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery, args: { team: "stalehand", ...args }, caller: who });
	const agcContent = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const release = Promise.withResolvers();
	const lockAcquired = Promise.withResolvers();
	const held = rt.handoffStore.withLockedState(team.teamRoot, async () => { lockAcquired.resolve(); await release.promise; });
	await lockAcquired.promise;
	const pendingSubmit = handoff({ action: "submit", role: "old", content: agcContent }, author);
	await new Promise((resolve) => setTimeout(resolve, 30));
	const swap = await rt.core.setRole(team.id, "old", replacement, boss);
	const startDuring = await runTaskAction({
		core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery,
		args: { action: "start", team: "stalehand", role: "helper", brief: "new task while submit waits" }, caller: boss,
	});
	release.resolve();
	await held;
	const staleRes = await pendingSubmit;
	const logExistsAfterStale = fs.existsSync(handoffLogFile(team.teamRoot));
	const filesAfterStale = fs.existsSync(handoffDir(team.teamRoot)) ? fs.readdirSync(handoffDir(team.teamRoot)) : [];
	const templateExistsAfterStale = fs.existsSync(handoffTemplatePath(team.teamRoot));
	const freshSubmit = await handoff({ action: "submit", role: "old", content: agcContent }, replacement);
	const stored = freshSubmit.ok === true ? fs.readFileSync(path.join(handoffDir(team.teamRoot), freshSubmit.fileName), "utf8") : "";
	check("v2-handoff-stale-submit-facts: 持 handoffStore 锁让 submit 等待期间角色 old 作者→replacement 且新开任务（helper）；放锁后旧作者 submit 以 not-role-incumbent 拒绝（零内容/日志/模板写入）；新现任 replacement submit 成功，头部事实用锁内新鲜值（Current=replacement、Previous=旧作者、Open tasks 含新开任务）", 
		swap.ok !== false && startDuring.ok === true && staleRes.ok === false && staleRes.error?.code === "not-role-incumbent"
			&& logExistsAfterStale === false && filesAfterStale.length === 0 && templateExistsAfterStale === false
			&& freshSubmit.ok === true && freshSubmit.facts?.current === replacement && freshSubmit.facts?.previous?.startsWith(`${author}（任期至 `)
			&& freshSubmit.facts?.openTasks?.length === 1 && freshSubmit.facts.openTasks[0].taskId === startDuring.taskId
			&& stored.includes(`- Current (author): ${replacement}`) && stored.includes(`- Previous: ${author}（任期至 `)
			&& stored.includes(`- Open tasks: ${startDuring.taskId} helper（${helper}）since `));
}

// ---------------------------------------------------------------------------
// 3d) submit log-append failure must remove the just-written content file (no orphan)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "lf-boss", worker = "lf-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "logfail", teamRoot: dir("logfail-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2");
	const env = () => ({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery });
	const first = await runHandoffAction({ ...env(), args: { team: "logfail", action: "submit", role: "worker", content: contentV1 }, caller: worker });
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v1Bytes = fs.readFileSync(v1Path, "utf8");
	const flakyStore = {
		...rt.handoffStore,
		update(teamRoot, mutator) {
			return rt.handoffStore.update(teamRoot, (ctx) => mutator({
				...ctx,
				emit(fields) {
					if (fields.type === "submit") throw Object.assign(new Error("EIO: injected log append failure"), { code: "EIO" });
					return ctx.emit(fields);
				},
			}));
		},
	};
	const failed = await runHandoffAction({
		core: rt.core, handoffStore: flakyStore, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logfail", action: "submit", role: "worker", content: contentV2 }, caller: worker,
	});
	const logAfter = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v2Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const orphanExists = fs.existsSync(v2Path);
	const retry = await runHandoffAction({ ...env(), args: { team: "logfail", action: "submit", role: "worker", content: contentV2 }, caller: worker });
	check("v2-handoff-log-append-failure: 内容文件写成功但日志 append 抛 EIO → submit 返回 ok:false error.code=EIO；本次新建的 handoff-h-1-v2.md 已清理（无孤儿），handoff-v2.jsonl 字节不变、v1 文件完好；随后重试成功且仍为 h-1 v2（版本不跳号）、digest=sha256(存储文档)", 
		first.ok === true && failed.ok === false && failed.error?.code === "EIO" && orphanExists === false
			&& logAfter === logBefore && fs.readFileSync(v1Path, "utf8") === v1Bytes
			&& retry.ok === true && retry.handoffId === "h-1" && retry.version === 2 && retry.digest === sha256(fs.readFileSync(v2Path, "utf8")));
}

// ---------------------------------------------------------------------------
// 3e) template update policy: no side effects on corrupt log; exact old-template matching (no trim)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "ts-boss", w1 = "ts-w1", w2 = "ts-w2";
	for (const id of [boss, w1, w2]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const agc = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const env = () => ({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery });
	// (a) existing corrupt log + old built-in template -> handoff-corrupt, template untouched, no content file
	const teamCorrupt = await rt.core.createTeam({ name: "tplcorrupt", teamRoot: dir("tpl-corrupt-root") }, boss);
	await rt.core.addRole(teamCorrupt.id, "worker", boss);
	await rt.core.setRole(teamCorrupt.id, "worker", w1, boss);
	fs.mkdirSync(path.dirname(handoffTemplatePath(teamCorrupt.teamRoot)), { recursive: true });
	fs.writeFileSync(handoffTemplatePath(teamCorrupt.teamRoot), legacyHandoffTemplateText());
	fs.mkdirSync(handoffDir(teamCorrupt.teamRoot), { recursive: true });
	fs.writeFileSync(handoffLogFile(teamCorrupt.teamRoot), "not-json\n");
	const resCorrupt = await runHandoffAction({ ...env(), args: { team: "tplcorrupt", action: "submit", role: "worker", content: agc }, caller: w1 });
	const tmplAfterCorrupt = fs.readFileSync(handoffTemplatePath(teamCorrupt.teamRoot), "utf8");
	const corruptDirFiles = fs.readdirSync(handoffDir(teamCorrupt.teamRoot)).sort();
	// (b) old built-in template with 4 leading spaces is a modification -> custom-kept, never overwritten
	const teamSpace = await rt.core.createTeam({ name: "tplspace", teamRoot: dir("tpl-space-root") }, boss);
	await rt.core.addRole(teamSpace.id, "worker", boss);
	await rt.core.setRole(teamSpace.id, "worker", w2, boss);
	fs.mkdirSync(path.dirname(handoffTemplatePath(teamSpace.teamRoot)), { recursive: true });
	const spacedTemplate = `    ${legacyHandoffTemplateText()}`;
	fs.writeFileSync(handoffTemplatePath(teamSpace.teamRoot), spacedTemplate);
	const resSpace = await runHandoffAction({ ...env(), args: { team: "tplspace", action: "submit", role: "worker", content: agc }, caller: w2 });
	const tmplAfterSpace = fs.readFileSync(handoffTemplatePath(teamSpace.teamRoot), "utf8");
	check("v2-handoff-template-no-side-effect: 既有损坏 handoff-v2.jsonl + 旧内置模板 → submit 失败 handoff-corrupt，模板逐字未被升级、无内容文件（日志校验先于模板升级；失败零副作用）；旧内置模板首行仅前置 4 空格的修改版 → 不判 upgraded，custom-kept、文件逐字保留、warning；均非 trim 归一", 
		resCorrupt.ok === false && resCorrupt.error?.code === "handoff-corrupt" && tmplAfterCorrupt === legacyHandoffTemplateText() && corruptDirFiles.join(",") === "handoff-v2.jsonl"
			&& resSpace.ok === true && resSpace.templateStatus === "custom-kept" && resSpace.templateUpdated === false && typeof resSpace.warning === "string" && resSpace.warning.includes("未覆盖")
			&& tmplAfterSpace === spacedTemplate);
}

// ---------------------------------------------------------------------------
// 3f) handoff log atomic commit: fsync EIO AFTER write must leave old log prefix intact,
//     clean the new content file and allow retry/deliver/read without corrupt or version skip
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "fs-boss", worker = "fs-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "logflush", teamRoot: dir("logflush-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2");
	const submitWith = (store, content) => runHandoffAction({
		core: rt.core, handoffStore: store, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logflush", action: "submit", role: "worker", content }, caller: worker,
	});
	const first = await submitWith(rt.handoffStore, contentV1);
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v2Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const v1Bytes = fs.readFileSync(v1Path, "utf8");
	const failingFsyncStore = createHandoffStore({
		fsyncSync() { throw Object.assign(new Error("EIO: injected fsync failure after write"), { code: "EIO" }); },
	});
	const failed = await submitWith(failingFsyncStore, contentV2);
	const logAfter = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfter = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const v2ExistsAfterFailure = fs.existsSync(v2Path);
	const retry = await submitWith(rt.handoffStore, contentV2);
	const v2Stored = fs.readFileSync(v2Path, "utf8");
	const deliver = await runHandoffAction({
		core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logflush", action: "deliver", handoffId: "h-1", targetRole: "worker" }, caller: boss,
	});
	const read = await runHandoffAction({
		core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logflush", action: "read", handoffId: "h-1" }, caller: worker,
	});
	check("v2-handoff-log-fsync-atomic: 日志临时文件 write 后 fsync 抛 EIO → submit 失败(EIO)，原日志字节不变（无半提交 v2 事件）、本次新建正文已清理、无临时文件残留；重试成功仍 h-1 v2、digest=sha256(存储文档)；随后真实 deliver v2 + read 成功（version 2、content=完整存储文档），无 handoff-corrupt、不跳版本", 
		first.ok === true && failed.ok === false && failed.error?.code === "EIO" && logAfter === logBefore
			&& v2ExistsAfterFailure === false && filesAfter.length === 2 && filesAfter.includes("handoff-v2.jsonl") && filesAfter.includes("handoff-h-1-v1.md")
			&& fs.readFileSync(v1Path, "utf8") === v1Bytes
			&& retry.ok === true && retry.handoffId === "h-1" && retry.version === 2 && retry.digest === sha256(v2Stored)
			&& deliver.ok === true && deliver.version === 2 && read.ok === true && read.version === 2 && read.content === v2Stored && read.metadata.digest === sha256(v2Stored));
}

// ---------------------------------------------------------------------------
// 3g) handoff log atomic commit: partial writeSync failure and closeSync failure
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "io-boss", worker = "io-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "logio", teamRoot: dir("logio-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2");
	const submitWith = (store, content) => runHandoffAction({
		core: rt.core, handoffStore: store, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logio", action: "submit", role: "worker", content }, caller: worker,
	});
	const first = await submitWith(rt.handoffStore, contentV1);
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v2Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const partialWriteStore = createHandoffStore({
		writeSync(fd, buffer, offset, length) {
			fs.writeSync(fd, buffer, offset, Math.min(25, length));
			throw Object.assign(new Error("EIO: injected partial write"), { code: "EIO" });
		},
	});
	const failedPartial = await submitWith(partialWriteStore, contentV2);
	const logAfterPartial = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfterPartial = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const closeFaultStore = createHandoffStore({
		closeSync(fd) {
			fs.closeSync(fd);
			throw Object.assign(new Error("EIO: injected close failure after write+fsync"), { code: "EIO" });
		},
	});
	const failedClose = await submitWith(closeFaultStore, contentV2);
	const logAfterClose = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfterClose = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const renameFaultStore = createHandoffStore({
		renameSync() {
			throw Object.assign(new Error("EIO: injected rename failure"), { code: "EIO" });
		},
	});
	const failedRename = await submitWith(renameFaultStore, contentV2);
	const logAfterRename = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfterRename = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const retry = await submitWith(rt.handoffStore, contentV2);
	const v2Stored = fs.readFileSync(v2Path, "utf8");
	const deliver = await runHandoffAction({
		core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logio", action: "deliver", handoffId: "h-1", targetRole: "worker" }, caller: boss,
	});
	const read = await runHandoffAction({
		core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logio", action: "read", handoffId: "h-1" }, caller: worker,
	});
	check("v2-handoff-log-write-close-atomic: writeSync 部分写入后抛 EIO、closeSync 在写入+fsync 后抛错、renameSync 在 tmp fsync/close 后抛 EIO → 三种情况 submit 均失败(EIO)、原日志字节不变、本次正文与临时文件均清理（目录仅日志+v1）；随后重试成功仍 h-1 v2、digest 正确、deliver+read 成功且 content 一致（不跳号、不 handoff-corrupt）", 
		first.ok === true
			&& failedPartial.ok === false && failedPartial.error?.code === "EIO" && logAfterPartial === logBefore
			&& filesAfterPartial.length === 2 && filesAfterPartial.includes("handoff-v2.jsonl") && filesAfterPartial.includes("handoff-h-1-v1.md")
			&& failedClose.ok === false && failedClose.error?.code === "EIO" && logAfterClose === logBefore
			&& filesAfterClose.length === 2 && filesAfterClose.includes("handoff-v2.jsonl") && filesAfterClose.includes("handoff-h-1-v1.md")
			&& failedRename.ok === false && failedRename.error?.code === "EIO" && logAfterRename === logBefore
			&& filesAfterRename.length === 2 && filesAfterRename.includes("handoff-v2.jsonl") && filesAfterRename.includes("handoff-h-1-v1.md")
			&& fs.existsSync(v2Path)
			&& retry.ok === true && retry.handoffId === "h-1" && retry.version === 2 && retry.digest === sha256(v2Stored)
			&& deliver.ok === true && deliver.version === 2 && read.ok === true && read.version === 2 && read.content === v2Stored && read.metadata.digest === sha256(v2Stored));
}

// ---------------------------------------------------------------------------
// 3g2) short write returned NORMALLY (no exception): appendLineSync must reject short-write
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "sw-boss", worker = "sw-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "logshort", teamRoot: dir("logshort-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2");
	const submitWith = (store, content) => runHandoffAction({
		core: rt.core, handoffStore: store, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "logshort", action: "submit", role: "worker", content }, caller: worker,
	});
	const first = await submitWith(rt.handoffStore, contentV1);
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v2Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const shortWriteStore = createHandoffStore({
		writeSync(fd, buffer, offset, length) {
			// Write only a prefix and return the short count WITHOUT throwing.
			return fs.writeSync(fd, buffer, offset, Math.min(25, length));
		},
	});
	const failedShort = await submitWith(shortWriteStore, contentV2);
	const logAfterShort = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfterShort = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const shortV2Exists = fs.existsSync(v2Path);
	const retry = await submitWith(rt.handoffStore, contentV2);
	const v2Stored = fs.readFileSync(v2Path, "utf8");
	const parsed = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	check("v2-handoff-log-short-write-atomic: write hook 只写前缀且正常返回（不抛错、返回短写字节数）→ appendLineSync 校验 write 返回值 n !== buf.length 抛 short-write；submit 失败 code short-write，原日志字节不变（无截断/半行/丢事件）、本次新建正文与临时文件均清理（目录仅日志+v1）；重试成功仍 h-1 v2、digest 正确、日志合法含 2 条 submit", 
		first.ok === true && failedShort.ok === false && failedShort.error?.code === "short-write"
			&& logAfterShort === logBefore && shortV2Exists === false
			&& filesAfterShort.length === 2 && filesAfterShort.includes("handoff-v2.jsonl") && filesAfterShort.includes("handoff-h-1-v1.md")
			&& fs.readFileSync(v1Path, "utf8").length > 0
			&& retry.ok === true && retry.handoffId === "h-1" && retry.version === 2 && retry.digest === sha256(v2Stored)
			&& parsed.events.filter((e) => e.type === "submit").length === 2 && parsed.handoffs[0].latestVersion === 2);
}

// ---------------------------------------------------------------------------
// 3g3) content body short write returned NORMALLY: writeContent must reject short-write
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "bs-boss", worker = "bs-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "bodyshort", teamRoot: dir("bodyshort-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2") + "\n补充：正文长度明显超过 23 字节，用于验证短写检测。";
	const submitWith = (store, content) => runHandoffAction({
		core: rt.core, handoffStore: store, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "bodyshort", action: "submit", role: "worker", content }, caller: worker,
	});
	const first = await submitWith(rt.handoffStore, contentV1);
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v2Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const v1Bytes = fs.readFileSync(v1Path, "utf8");
	const bodyShortStore = createHandoffStore({
		contentWriteSync(fd, buffer, offset, length) {
			// Content temp-file write hook: write only a prefix and return the short count normally.
			return fs.writeSync(fd, buffer, offset, Math.min(23, length));
		},
	});
	const failed = await submitWith(bodyShortStore, contentV2);
	const logAfter = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const filesAfter = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	const v2ExistsAfterFailure = fs.existsSync(v2Path);
	const retry = await submitWith(rt.handoffStore, contentV2);
	const v2Stored = fs.readFileSync(v2Path, "utf8");
	check("v2-handoff-content-short-write-atomic: 正文写入 hook 只写前 23 B 且正常返回（不抛错）→ writeContent 校验 written !== buf.length 抛 short-write；submit 失败 code short-write、原日志字节不变、本次正文 tmp/目标均无残留（目录仅日志+v1）、v1 完好；重试成功仍 h-1 v2、digest=sha256(存储文档)、正文完整（截断正文绝不落成正式内容）", 
		first.ok === true && failed.ok === false && failed.error?.code === "short-write" && logAfter === logBefore
			&& v2ExistsAfterFailure === false && filesAfter.length === 2 && filesAfter.includes("handoff-v2.jsonl") && filesAfter.includes("handoff-h-1-v1.md")
			&& fs.readFileSync(v1Path, "utf8") === v1Bytes
			&& retry.ok === true && retry.handoffId === "h-1" && retry.version === 2 && retry.digest === sha256(v2Stored) && fs.statSync(v2Path).size > 23);
}

// ---------------------------------------------------------------------------
// 3h) no-clobber: an unregistered same-name next-version file must never be overwritten or deleted
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "nc-boss", worker = "nc-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "noclob", teamRoot: dir("noclob-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const contentV1 = ["## Changed", "v1 changed", "## Verified", "v1 verified", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const contentV2 = contentV1.replaceAll("v1", "v2");
	const submitWith = (store, content) => runHandoffAction({
		core: rt.core, handoffStore: store, taskStore: rt.taskStore, delivery: rt.delivery,
		args: { team: "noclob", action: "submit", role: "worker", content }, caller: worker,
	});
	const first = await submitWith(rt.handoffStore, contentV1);
	const logBefore = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const v1Path = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	const v1Bytes = fs.readFileSync(v1Path, "utf8");
	const sentinelPath = path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md");
	const sentinelText = "LEGACY UNREGISTERED ORPHAN SENTINEL\n";
	fs.writeFileSync(sentinelPath, sentinelText);
	// A store whose log append write would throw EIO: writeContent must already reject
	// before any append, and the pre-existing sentinel must stay untouched.
	const failingAppendStore = createHandoffStore({
		writeSync() { throw Object.assign(new Error("EIO: injected log append failure"), { code: "EIO" }); },
	});
	const blockedFault = await submitWith(failingAppendStore, contentV2);
	const blockedReal = await submitWith(rt.handoffStore, contentV2);
	const logAfter = fs.readFileSync(handoffLogFile(team.teamRoot), "utf8");
	const sentinelAfter = fs.readFileSync(sentinelPath, "utf8");
	const filesAfter = fs.readdirSync(handoffDir(team.teamRoot)).sort();
	check("v2-handoff-content-noclobber: 预先放置未登记的同名下一版哨兵 handoff-h-1-v2.md 时 submit v2 → 拒绝 handoff-content-exists（no-clobber，零覆盖零删除），哨兵字节原样、日志字节不变、无 tmp 残留；用会在日志 append 抛 EIO 的 store 也在覆盖前同样拒绝且哨兵原样；v1 文件与模板不受影响（不把同名遗留文件当作本次新建去 unlink）", 
		first.ok === true && blockedFault.ok === false && blockedFault.error?.code === "handoff-content-exists"
			&& blockedReal.ok === false && blockedReal.error?.code === "handoff-content-exists"
			&& sentinelAfter === sentinelText && logAfter === logBefore
			&& filesAfter.length === 3 && filesAfter.includes("handoff-v2.jsonl") && filesAfter.includes("handoff-h-1-v1.md") && filesAfter.includes("handoff-h-1-v2.md")
			&& fs.readFileSync(v1Path, "utf8") === v1Bytes && fs.existsSync(handoffTemplatePath(team.teamRoot)));
}
// ---------------------------------------------------------------------------
// 4) teamId isolation across delete + same-name/same-teamRoot recreation
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const bossA = "old-boss", workerA = "old-worker", bossB = "new-boss", workerB = "new-worker";
	for (const id of [bossA, workerA, bossB, workerB]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const root = dir("reuse-root");
	const teamA = await rt.core.createTeam({ name: "reuse", teamRoot: root }, bossA);
	await rt.core.addRole(teamA.id, "worker", bossA);
	await rt.core.setRole(teamA.id, "worker", workerA, bossA);
	const taskEnv = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const handEnv = { core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery };
	const oldStart = await runTaskAction({ ...taskEnv, args: { action: "start", team: "reuse", role: "worker", brief: "old brief" }, caller: bossA });
	const oldDone = await runTaskAction({ ...taskEnv, args: { action: "done", team: "reuse", taskId: oldStart.taskId, result: "old secret result" }, caller: workerA });
	const oldContent = ["## Changed", "old secret changed", "## Verified", "old secret verified", "## Not verified", "old secret not-verified", "## Open questions", "old secret questions", "## Repository", "old secret repository", "## Next action", "old secret next"].join("\n");
	const oldSubmit = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "submit", role: "worker", content: oldContent }, caller: workerA });
	const oldDeleted = await rt.core.deleteTeam(teamA.id, bossA, { confirm: () => true });
	// Another coordinator recreates a team with the SAME name and SAME teamRoot (different uuid).
	const teamB = await rt.core.createTeam({ name: "reuse", teamRoot: root }, bossB);
	await rt.core.addRole(teamB.id, "worker", bossB);
	await rt.core.setRole(teamB.id, "worker", workerB, bossB);
	// New team must not see / operate the old team's records.
	const oldTaskGet = await runTaskAction({ ...taskEnv, args: { action: "get", team: "reuse", taskId: oldStart.taskId }, caller: bossB });
	const oldTaskDone = await runTaskAction({ ...taskEnv, args: { action: "done", team: "reuse", taskId: oldStart.taskId, result: "overwrite" }, caller: bossA });
	const oldDeliver = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "deliver", handoffId: oldSubmit.handoffId, targetRole: "worker" }, caller: bossB });
	const oldRead = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "read", handoffId: oldSubmit.handoffId }, caller: workerB });
	// New team's own task/handoff flow works with new records (fresh numbers, no reuse of old ids).
	const newStart = await runTaskAction({ ...taskEnv, args: { action: "start", team: "reuse", role: "worker", brief: "new brief" }, caller: bossB });
	const newDone = await runTaskAction({ ...taskEnv, args: { action: "done", team: "reuse", taskId: newStart.taskId, result: "new result" }, caller: workerB });
	const newTaskGet = await runTaskAction({ ...taskEnv, args: { action: "get", team: "reuse", taskId: newStart.taskId }, caller: bossB });
	const newContent = oldContent.replaceAll("old secret", "new content");
	const newSubmit = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "submit", role: "worker", content: newContent }, caller: workerB });
	const newDeliver = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "deliver", handoffId: newSubmit.handoffId, targetRole: "worker" }, caller: bossB });
	const newRead = await runHandoffAction({ ...handEnv, args: { team: "reuse", action: "read", handoffId: newSubmit.handoffId }, caller: workerB });
	const taskState = parseTaskEvents(fs.readFileSync(tasksV2FilePath(root), "utf8"));
	const handState = parseHandoffEvents(fs.readFileSync(handoffLogFile(root), "utf8"));
	const oldTaskRecord = taskState.tasks.find((t) => t.taskId === oldStart.taskId);
	const oldHand = handState.handoffs.find((h) => h.handoffId === oldSubmit.handoffId);
	check("v2-task-handoff-teamid-isolation: 删旧队→另一 coordinator 同名同 teamRoot 重建（新 UUID）：新 coordinator task.get 旧 taskId → task-not-found、旧 assignee 也不能在新队 done；handoff.deliver/read 旧 handoffId → handoff-not-found（零 bind、不泄露正文）；新队自己的 task/handoff 正常（新 taskId/handoffId 不复用旧号、绑定新 teamId）；旧记录仍保留在文件且带旧 teamId/原 result/正文不对新队可见",
		oldDeleted.deleted === true && teamA.id !== teamB.id && oldStart.ok === true && oldDone.ok === true
			&& oldTaskGet.ok === false && oldTaskGet.error.code === "task-not-found" && oldTaskDone.ok === false && oldTaskDone.error.code === "task-not-found"
			&& oldDeliver.ok === false && oldDeliver.error.code === "handoff-not-found" && oldRead.ok === false && oldRead.error.code === "handoff-not-found" && oldRead.content === undefined
			&& newStart.ok === true && newStart.taskId !== oldStart.taskId && newStart.task.teamId === teamB.id && newDone.ok === true && newTaskGet.ok === true && newTaskGet.task.result === "new result" && newTaskGet.task.teamId === teamB.id
			&& newSubmit.ok === true && newSubmit.handoffId !== oldSubmit.handoffId && newDeliver.ok === true && newRead.ok === true && newRead.content.includes(newContent) && !newRead.content.includes("old secret") && newRead.content.includes(`- Team: reuse（id ${teamB.id}）`) && newRead.metadata.digest === sha256(newRead.content) && oldHand.deliveries.length === 0
			&& oldTaskRecord !== undefined && oldTaskRecord.teamId === teamA.id && oldTaskRecord.status === "done" && oldTaskRecord.result === "old secret result"
			&& oldHand !== undefined && oldHand.teamId === teamA.id && oldHand.latestVersion === 1 && oldHand.deliveries.length === 0
			&& handState.handoffs.find((h) => h.handoffId === newSubmit.handoffId).teamId === teamB.id);
}

// ---------------------------------------------------------------------------
// 5) Step 3a: task activity event (persisted lastActiveAt, strict parser)
// ---------------------------------------------------------------------------
{
	const startEvt = { seq: 1, type: "start", taskId: "t-1", teamId: "team-a", team: "ta", assigneeRole: "w", assigneeSessionId: "s-w", startedAt: "2027-01-02T00:00:00.000Z", brief: "b" };
	const actEvt = { seq: 2, type: "activity", taskId: "t-1", teamId: "team-a", sessionId: "s-w", at: "2027-01-02T00:05:00.000Z" };
	const text = (events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
	const parsed = parseTaskEvents(text([startEvt, actEvt]));
	const corruptCode = (events) => { try { parseTaskEvents(text(events)); return "resolved"; } catch (error) { return error?.code; } };
	const wrongSession = corruptCode([startEvt, { ...actEvt, sessionId: "s-other" }]);
	const wrongTeam = corruptCode([startEvt, { ...actEvt, teamId: "team-b" }]);
	const unknownTask = corruptCode([startEvt, { ...actEvt, taskId: "t-9" }]);
	const badAt = corruptCode([startEvt, { ...actEvt, at: "not-a-date" }]);
	const extraField = corruptCode([startEvt, { ...actEvt, extra: 1 }]);
	const afterDone = corruptCode([startEvt, { seq: 2, type: "done", taskId: "t-1", teamId: "team-a", sessionId: "s-w", at: "2027-01-02T00:04:00.000Z", result: "r" }, { ...actEvt, seq: 3 }]);
	check("v2-task-activity-event: activity 事件 append-only 严格解析——start+activity 后 derived task.lastActiveAt=activity.at（初始=startedAt），seq 连续、事件 2 条；错误 sessionId / 错误 teamId / 引用未知任务 / 非法 at / 未知字段 / 终态后再 activity 均 tasks-v2-corrupt", 
		parsed.tasks.length === 1 && parsed.tasks[0].lastActiveAt === actEvt.at && parsed.tasks[0].status === "open" && parsed.events.length === 2
			&& parsed.events[1].type === "activity" && parsed.events[1].seq === 2
			&& wrongSession === "tasks-v2-corrupt" && wrongTeam === "tasks-v2-corrupt" && unknownTask === "tasks-v2-corrupt"
			&& badAt === "tasks-v2-corrupt" && extraField === "tasks-v2-corrupt" && afterDone === "tasks-v2-corrupt");
}

// ---------------------------------------------------------------------------
// 6) Step 3a: task watchdog — only assignee's own send refreshes; per-cycle
//    reminders to coordinator with session readings; done stops; timer dispose
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_800_000_000;
	const timers = [];
	const cleared = [];
	const setTimer = (fn, ms) => { const handle = { fn, ms, cleared: false }; timers.push(handle); return handle; };
	const clearTimer = (handle) => { if (handle) { handle.cleared = true; cleared.push(handle); } };
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("wd-home"), now: () => clock,
		watchdogMinutes: 10, watchdogGraceMs: 5000, watchdogPollIntervalMs: 1000, setTimer, clearTimer,
	});
	const boss = "wd-boss", worker = "wd-worker", other = "wd-other";
	for (const id of [boss, worker, other]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: 42, sessionListMetadata: { lastPromptAt: clock } }, { cwd: DEFAULT_CWD });
	const team = await rt.core.createTeam({ name: "wd", teamRoot: dir("wd-root") }, boss);
	for (const role of ["worker", "other"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "other", other, boss);
	const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const readTask = (id) => parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).tasks.find((task) => task.taskId === id);
	const start1 = await runTaskAction({ ...env, args: { action: "start", team: "wd", role: "worker", brief: "watchdog task" }, caller: boss });
	const startedMs = Date.parse(start1.task.startedAt);
	const wd = rt.watchdog;
	await wd.start();
	const timersAfterStart = timers.length;
	const boss0 = host.live.get(boss).followups.length;
	const initialTask = readTask(start1.taskId);
	// before period: no reminder
	clock = startedMs + 4000;
	await wd.tick();
	const bossAt4s = host.live.get(boss).followups.length;
	// at 10 minutes (cycle 1): one reminder with task/role/session/readings
	clock = startedMs + 10 * 60_000;
	await wd.tick();
	const bossAfterR1 = host.live.get(boss).followups.length;
	const msg1 = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const r1 = wd.readingsFor(team.id).find((entry) => entry.taskId === start1.taskId);
	const st = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "wd" }, caller: boss, agents: host.agents, watchdog: rt.watchdog, blockStore: rt.blockStore });
	const stText = formatStatusResult(st);
	// same cycle again: no second reminder
	clock = startedMs + 10 * 60_000 + 60_000;
	await wd.tick();
	const bossAfterR1Extra = host.live.get(boss).followups.length;
	// coordinator probe does NOT refresh lastActiveAt
	const probe = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "wd", role: "worker", message: "probe" }, sender: boss });
	const afterProbe = readTask(start1.taskId);
	// another member's send to assignee does NOT refresh
	const otherSend = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "wd", role: "worker", message: "from other" }, sender: other });
	const afterOther = readTask(start1.taskId);
	// at 20 minutes (cycle 2): second reminder
	clock = startedMs + 20 * 60_000;
	await wd.tick();
	const bossAfterR2 = host.live.get(boss).followups.length;
	const msg2 = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const r2 = wd.readingsFor(team.id).find((entry) => entry.taskId === start1.taskId);
	// assignee's own send (even to a non-coordinator role) refreshes lastActiveAt (persisted activity)
	clock = startedMs + 25 * 60_000;
	const workerSend = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "wd", role: "other", message: "from worker" }, sender: worker });
	const afterActivity = readTask(start1.taskId);
	const activityEvents1 = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).events.filter((event) => event.type === "activity");
	// next reminder is 35 min (25+10), NOT 30 min
	clock = startedMs + 30 * 60_000;
	await wd.tick();
	const bossAt30 = host.live.get(boss).followups.length;
	clock = startedMs + 35 * 60_000;
	await wd.tick();
	const bossAfterR3 = host.live.get(boss).followups.length;
	const msg3 = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const r3 = wd.readingsFor(team.id).find((entry) => entry.taskId === start1.taskId);
	// second assignee send resets again
	clock = startedMs + 40 * 60_000;
	const workerSend2 = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "wd", role: "other", message: "second" }, sender: worker });
	const afterActivity2 = readTask(start1.taskId);
	// done stops watchdog reminders (and notification is the only extra boss followup)
	clock = startedMs + 45 * 60_000;
	const done = await runTaskAction({ ...env, args: { action: "done", team: "wd", taskId: start1.taskId, result: "done" }, caller: worker });
	const bossAfterDoneNotify = host.live.get(boss).followups.length;
	clock = startedMs + 20 * 60_000 * 3;
	await wd.tick();
	const bossAfterDoneTick = host.live.get(boss).followups.length;
	const readingsAfterDone = wd.readingsFor(team.id);
	// dispose clears the poll timer
	const liveTimersBeforeDispose = timers.filter((handle) => !handle.cleared).length;
	wd.dispose();
	const timersAfterDispose = timers.length;
	await wd.tick();
	const timersAfterDisposeTick = timers.length;
	check("v2-task-watchdog-cycle: open 任务从 start 起、lastActiveAt=startedAt；看门狗 10 分钟周期（测试时钟/假定时器）——10/20 分钟各经 delivery 提醒 coordinator 一次（含 taskId/角色/绑定 session/已持续/距上次活跃/提醒次数/存活·运行态·最近活动·上下文水位读数）；同周期再 tick 不重复；coordinator probe 与 other→assignee 均不刷新 lastActiveAt；assignee 自己 send（发给非 coordinator 也算）追加持久 activity 并重置周期（30 分钟不提醒、35 分钟第 3 次）；done 后不再提醒且 readings 清空；dispose 清理定时器且不再排新定时器", 
		initialTask.lastActiveAt === start1.task.startedAt && timersAfterStart >= 1 && bossAt4s === boss0
			&& bossAfterR1 === boss0 + 1 && msg1.includes("任务看门狗提醒") && msg1.includes(start1.taskId) && msg1.includes("角色：worker") && msg1.includes(`绑定会话：${worker}`) && msg1.includes("已持续：10.0 分钟") && msg1.includes("距上次活跃：10.0 分钟") && msg1.includes("提醒次数：第 1 次") && msg1.includes("存活=存活") && msg1.includes("运行态=idle") && msg1.includes("上下文水位=42") && msg1.includes("最近活动=")
			&& r1?.reminderCount === 1 && r1?.lastActiveAt === start1.task.startedAt && r1?.lastReminderAt === new Date(startedMs + 10 * 60_000).toISOString() && r1?.nextRemindAt === new Date(startedMs + 20 * 60_000).toISOString()
			&& st.ok === true && st.teams[0].openTasks[0].lastActiveAt === start1.task.startedAt && st.teams[0].openTasks[0].reminderCount === 1 && st.teams[0].openTasks[0].nextRemindAt === new Date(startedMs + 20 * 60_000).toISOString() && stText.includes("任务看门狗：已接入（周期 10 分钟") && stText.includes("提醒 1 次；下次提醒")
			&& bossAfterR1Extra === bossAfterR1
			&& probe.ok === true && afterProbe.lastActiveAt === start1.task.startedAt && otherSend.ok === true && afterOther.lastActiveAt === start1.task.startedAt
			&& bossAfterR2 === bossAfterR1 + 1 && msg2.includes("提醒次数：第 2 次") && r2?.reminderCount === 2
			&& workerSend.ok === true && afterActivity.lastActiveAt === new Date(startedMs + 25 * 60_000).toISOString() && activityEvents1.length === 1 && activityEvents1[0].sessionId === worker && activityEvents1[0].taskId === start1.taskId
			&& bossAt30 === bossAfterR2 && bossAfterR3 === bossAfterR2 + 1 && msg3.includes("提醒次数：第 3 次") && r3?.reminderCount === 3 && r3?.lastActiveAt === new Date(startedMs + 25 * 60_000).toISOString() && r3?.nextRemindAt === new Date(startedMs + 45 * 60_000).toISOString()
			&& workerSend2.ok === true && afterActivity2.lastActiveAt === new Date(startedMs + 40 * 60_000).toISOString()
			&& done.ok === true && done.task.status === "done" && bossAfterDoneTick === bossAfterDoneNotify && readingsAfterDone.length === 0
			&& liveTimersBeforeDispose >= 1 && timersAfterDispose === timersAfterDisposeTick && wd.running === false && timers.every((handle) => handle.cleared));
}

// ---------------------------------------------------------------------------
// 6b) watchdog restart recovery: cleanup catch-up reminder AFTER startup grace, once
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_900_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("wdr-home"), now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 5000, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "wdr-boss", worker = "wdr-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "wdr", teamRoot: dir("wdr-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const start = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "wdr", role: "worker", brief: "restart task" }, caller: boss });
	const startedMs = Date.parse(start.task.startedAt);
	const boss0 = host.live.get(boss).followups.length;
	// restart at lastActive+25min: overdue (cycle 2), but must wait for startup grace then catch up ONCE
	clock = startedMs + 25 * 60_000;
	const rt2 = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: rt.home, now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 5000, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	await rt2.watchdog.start();
	const bossDuringGrace = host.live.get(boss).followups.length;
	const rGrace = rt2.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	clock = startedMs + 25 * 60_000 + 5000;
	await rt2.watchdog.tick();
	const bossAfterCatchup = host.live.get(boss).followups.length;
	const catchupMsg = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const rAfterCatchup = rt2.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	await rt2.watchdog.tick();
	const bossAfterCatchupExtra = host.live.get(boss).followups.length;
	// next aligned boundary is startedAt+30min (cycle 3) — NOT grace+10min
	clock = startedMs + 30 * 60_000;
	await rt2.watchdog.tick();
	const bossAfterNextBoundary = host.live.get(boss).followups.length;
	const msgNext = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	check("v2-task-watchdog-restart-grace: 重启后从 tasks-v2 的 open 任务+lastActiveAt 恢复；已超时 25 分钟的任务在启动宽限内（默认 5s，测试注入）不提醒（nextRemindAt=graceUntil）；宽限到期后只补一次提醒（提醒次数第 1 次，非按错过周期连发）；同周期再 tick 不重复；下一次提醒回到对齐周期边界 startedAt+30min（第 2 次）", 
		rt2.watchdog.minutes === 10 && rt2.watchdog.graceMs === 5000
			&& bossDuringGrace === boss0 && rGrace?.inStartupGrace === true && rGrace?.reminderCount === 0 && rGrace?.nextRemindAt === new Date(startedMs + 25 * 60_000 + 5000).toISOString()
			&& bossAfterCatchup === boss0 + 1 && catchupMsg.includes("提醒次数：第 1 次") && catchupMsg.includes("已持续：25.1 分钟") && rAfterCatchup?.reminderCount === 1 && rAfterCatchup?.lastReminderAt === new Date(startedMs + 25 * 60_000 + 5000).toISOString() && rAfterCatchup?.nextRemindAt === new Date(startedMs + 30 * 60_000).toISOString()
			&& bossAfterCatchupExtra === bossAfterCatchup
			&& bossAfterNextBoundary === bossAfterCatchup + 1 && msgNext.includes("提醒次数：第 2 次"));
}

// ---------------------------------------------------------------------------
// 6c) watchdog reminder delivery failure: recorded, retried next poll, never marks task done
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_950_000_000;
	const baseRt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("wdf-home"), now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 0, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "wdf-boss", worker = "wdf-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await baseRt.core.createTeam({ name: "wdf", teamRoot: dir("wdf-root") }, boss);
	await baseRt.core.addRole(team.id, "worker", boss);
	await baseRt.core.setRole(team.id, "worker", worker, boss);
	const start = await runTaskAction({ core: baseRt.core, taskStore: baseRt.taskStore, delivery: baseRt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "wdf", role: "worker", brief: "failure task" }, caller: boss });
	const startedMs = Date.parse(start.task.startedAt);
	let failNext = true;
	const flakyDelivery = {
		...baseRt.delivery,
		async ensureLive(id, opts) {
			if (id === boss && failNext) return { ok: false, reason: "resume-failed", detail: "injected watchdog delivery failure" };
			return baseRt.delivery.ensureLive(id, opts);
		},
	};
	clock = startedMs + 10 * 60_000;
	const rtFail = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: baseRt.home, now: () => clock, delivery: flakyDelivery,
		watchdogMinutes: 10, watchdogGraceMs: 0, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss0 = host.live.get(boss).followups.length;
	await rtFail.watchdog.start();
	const bossAfterFail = host.live.get(boss).followups.length;
	const rFail = rtFail.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	const taskAfterFail = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).tasks.find((task) => task.taskId === start.taskId);
	failNext = false;
	await rtFail.watchdog.tick();
	const bossAfterRetry = host.live.get(boss).followups.length;
	const rRetry = rtFail.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	const taskAfterRetry = parseTaskEvents(fs.readFileSync(tasksV2FilePath(team.teamRoot), "utf8")).tasks.find((task) => task.taskId === start.taskId);
	check("v2-task-watchdog-delivery-failure: 提醒投递失败（ensureLive refused）不崩溃、不把任务当 done/abandoned（仍 open）；失败记录 lastError 且不计提醒次数、不标记本周期已提醒；下一次轮询重试成功，提醒次数=1、lastError 清空、任务仍 open", 
		bossAfterFail === boss0 && rFail?.reminderCount === 0 && typeof rFail?.lastError === "string" && rFail.lastError.includes("resume-failed") && taskAfterFail?.status === "open"
			&& bossAfterRetry === boss0 + 1 && rRetry?.reminderCount === 1 && rRetry?.lastError === null && taskAfterRetry?.status === "open");
}
// ---------------------------------------------------------------------------
// 7) Step 3a watchdog race fixes: final freshness gate, dispose generation, fresh status ledger
// ---------------------------------------------------------------------------
{
	const setupRace = async (mode) => {
		const host = makeHost();
		let clock = 1_800_960_000_000;
		const arrived = Promise.withResolvers();
		const gate = Promise.withResolvers();
		let pauseCoord = false;
		let pausedOnce = false;
		const rt = createV2Runtime({
			ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
			home: dir(`wdrace-${mode}-home`), now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 0, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
		});
		const boss = `${mode}-boss`, worker = `${mode}-worker`, other = `${mode}-other`;
		for (const id of [boss, worker, other]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
		const teamName = `wdrace${mode}`;
		const team = await rt.core.createTeam({ name: teamName, teamRoot: dir(`wdrace-${mode}-root`) }, boss);
		for (const role of ["worker", "other"]) await rt.core.addRole(team.id, role, boss);
		await rt.core.setRole(team.id, "worker", worker, boss);
		await rt.core.setRole(team.id, "other", other, boss);
		const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
		const start = await runTaskAction({ ...env, args: { action: "start", team: teamName, role: "worker", brief: "watchdog race" }, caller: boss });
		const startedMs = Date.parse(start.task.startedAt);
		const slowDelivery = {
			...rt.delivery,
			async ensureLive(id, opts) {
				const live = await rt.delivery.ensureLive(id, opts);
				if (pauseCoord && id === boss && !pausedOnce) {
					pausedOnce = true;
					arrived.resolve();
					await gate.promise;
				}
				return live;
			},
		};
		const wd = createTaskWatchdog({
			core: rt.core, taskStore: rt.taskStore, delivery: slowDelivery, agents: host.agents, sessionQuery: host.sessionQuery,
			now: () => clock, minutes: 10, graceMs: 0, pollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
		});
		await wd.start();
		clock = startedMs + 10 * 60_000;
		pauseCoord = true;
		const pending = wd.tick();
		await arrived.promise;
		return { host, rt, env, team, teamName, start, startedMs, wd, gate, pending, boss, worker, other, setClock: (value) => { clock = value; } };
	};

	// (a) assignee's send refreshes activity while watchdog waits for coordinator ensureLive
	{
		const s = await setupRace("activity");
		const refresh = await runSend({ core: s.rt.core, delivery: s.rt.delivery, rateLimiter: s.rt.rateLimiter, blockStore: s.rt.blockStore, taskStore: s.rt.taskStore, args: { team: s.teamName, role: "other", message: "refresh during watchdog" }, sender: s.worker });
		s.gate.resolve();
		await s.pending;
		const bossAfterStale = s.host.live.get(s.boss).followups.length;
		const rAfterStale = s.wd.readingsFor(s.team.id).find((entry) => entry.taskId === s.start.taskId);
		s.setClock(s.startedMs + 20 * 60_000);
		await s.wd.tick();
		const bossAfterNext = s.host.live.get(s.boss).followups.length;
		const msgNext = s.host.live.get(s.boss).followups.at(-1)?.content?.[0]?.text ?? "";
		const rNext = s.wd.readingsFor(s.team.id).find((entry) => entry.taskId === s.start.taskId);
		check("v2-watchdog-race-activity: watchdog 暂停在 coordinator ensureLive 时 assignee 成功 send 刷活 → 放行后最终重验发现 lastActiveAt 已变，放弃旧提醒、0 条入队；正确刷新周期读数（lastActiveAt=新值、next=T+10min、reminderCount=0）；到新边界（+20min 时 elapsed=10min）正常发第 1 次提醒、正文用新 lastActiveAt", 
			refresh.ok === true && bossAfterStale === 0
				&& rAfterStale?.lastActiveAt === new Date(s.startedMs + 10 * 60_000).toISOString() && rAfterStale?.reminderCount === 0 && rAfterStale?.nextRemindAt === new Date(s.startedMs + 20 * 60_000).toISOString()
				&& bossAfterNext === 1 && msgNext.includes("提醒次数：第 1 次") && msgNext.includes(new Date(s.startedMs + 10 * 60_000).toISOString())
				&& rNext?.reminderCount === 1 && rNext?.lastActiveAt === new Date(s.startedMs + 10 * 60_000).toISOString() && rNext?.nextRemindAt === new Date(s.startedMs + 30 * 60_000).toISOString());
	}

	// (b) assignee calls done while watchdog waits for coordinator ensureLive
	{
		const s = await setupRace("done");
		const done = await runTaskAction({ ...s.env, args: { action: "done", team: s.teamName, taskId: s.start.taskId, result: "done during watchdog" }, caller: s.worker });
		const bossAfterDoneNotify = s.host.live.get(s.boss).followups.length;
		s.gate.resolve();
		await s.pending;
		const bossAfterStale = s.host.live.get(s.boss).followups.length;
		const readingsAfter = s.wd.readingsFor(s.team.id);
		const taskAfter = parseTaskEvents(fs.readFileSync(tasksV2FilePath(s.team.teamRoot), "utf8")).tasks.find((task) => task.taskId === s.start.taskId);
		check("v2-watchdog-race-done: watchdog 暂停在 coordinator ensureLive 时 assignee done 成功（done 通知另计）→ 放行后最终重验发现任务已终态，放弃旧提醒、0 条额外入队（boss 后续 followup 数=done 通知后不变）；readings 清空、任务保持 done", 
			done.ok === true && bossAfterStale === bossAfterDoneNotify && readingsAfter.length === 0 && taskAfter?.status === "done");
	}

	// (c) dispose while watchdog waits for coordinator ensureLive
	{
		const s = await setupRace("dispose");
		s.wd.dispose();
		s.gate.resolve();
		await s.pending;
		const bossAfterDispose = s.host.live.get(s.boss).followups.length;
		const readingsAfterDispose = s.wd.readingsFor(s.team.id);
		await s.wd.tick();
		const readingsAfterTick = s.wd.readingsFor(s.team.id);
		check("v2-watchdog-race-dispose: watchdog 暂停在 coordinator ensureLive 时 dispose() → 放行后代次校验失败，不入队提醒（boss followup 0）、不写回状态/readings（不复活：readings 空）；随后 tick 不执行也不复活", 
			s.wd.running === false && bossAfterDispose === 0 && readingsAfterDispose.length === 0 && readingsAfterTick.length === 0);
	}

	// (d) status must use the latest ledger (not stale watchdog cache)
	{
		const host = makeHost();
		let clock = 1_800_970_000_000;
		const rt = createV2Runtime({
			ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
			home: dir("wdcache-home"), now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 0, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
		});
		const boss = "wc-boss", worker = "wc-worker", other = "wc-other";
		for (const id of [boss, worker, other]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
		const team = await rt.core.createTeam({ name: "wdcache", teamRoot: dir("wdcache-root") }, boss);
		for (const role of ["worker", "other"]) await rt.core.addRole(team.id, role, boss);
		await rt.core.setRole(team.id, "worker", worker, boss);
		await rt.core.setRole(team.id, "other", other, boss);
		const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
		const start = await runTaskAction({ ...env, args: { action: "start", team: "wdcache", role: "worker", brief: "status cache task" }, caller: boss });
		const startedMs = Date.parse(start.task.startedAt);
		await rt.watchdog.start();
		clock = startedMs + 10 * 60_000;
		await rt.watchdog.tick();
		const bossAfterR1 = host.live.get(boss).followups.length;
		// assignee's send refreshes the ledger to T0+12min; status is called BEFORE any watchdog tick
		clock = startedMs + 12 * 60_000;
		const refresh = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "wdcache", role: "other", message: "refresh ledger" }, sender: worker });
		const st = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "wdcache" }, caller: boss, agents: host.agents, watchdog: rt.watchdog, blockStore: rt.blockStore });
		const rowTask = st.teams[0].openTasks[0];
		const stText = formatStatusResult(st);
		const cachedBeforeTick = rt.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
		// next tick at the new boundary T0+22min -> 2nd reminder
		clock = startedMs + 22 * 60_000;
		await rt.watchdog.tick();
		const bossAfterNext = host.live.get(boss).followups.length;
		const msgNext = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
		const rAfterTick = rt.watchdog.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
		check("v2-watchdog-status-fresh-ledger: send 把账本 lastActiveAt 刷到 T0+12min 后立即 status（未再 tick）以最新账本为准——显示 lastActiveAt=T0+12min、nextRemindAt=T0+22min（不再返回旧缓存 T0/T0+20min）、reminderCount 保留 1；随后 tick 在 T0+22min 正常发第 2 次提醒，读数 lastActiveAt=T0+12min、next=T0+32min", 
			refresh.ok === true && bossAfterR1 === 1 && cachedBeforeTick?.lastActiveAt === new Date(startedMs).toISOString()
				&& rowTask.lastActiveAt === new Date(startedMs + 12 * 60_000).toISOString() && rowTask.nextRemindAt === new Date(startedMs + 22 * 60_000).toISOString() && rowTask.reminderCount === 1
				&& stText.includes(new Date(startedMs + 12 * 60_000).toISOString()) && stText.includes(new Date(startedMs + 22 * 60_000).toISOString())
				&& bossAfterNext === bossAfterR1 + 1 && msgNext.includes("提醒次数：第 2 次") && msgNext.includes(new Date(startedMs + 12 * 60_000).toISOString())
				&& rAfterTick?.reminderCount === 2 && rAfterTick?.lastActiveAt === new Date(startedMs + 12 * 60_000).toISOString() && rAfterTick?.nextRemindAt === new Date(startedMs + 32 * 60_000).toISOString());
	}
}

// ---------------------------------------------------------------------------
// 8) Step 3a: task ledger atomic append — activity short write / EIO never damages the log
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_999_000_000;
	const realWrite = fs.writeSync;
	let fault = "short";
	const flakyTaskStore = createTaskStore({
		now: () => clock,
		writeSync(fd, buffer, offset, length) {
			const text = buffer.toString("utf8");
			if (text.includes('"type":"activity"')) {
				if (fault === "short") {
					// Normal return with a short byte count: must be rejected as short-write.
					return realWrite(fd, buffer, offset, Math.min(23, length));
				}
				if (fault === "eio") {
					// Write a prefix then throw EIO: temp cleanup must keep the original log intact.
					realWrite(fd, buffer, offset, Math.min(23, length));
					throw Object.assign(new Error("EIO: injected activity append failure"), { code: "EIO" });
				}
			}
			return realWrite(fd, buffer, offset, length);
		},
	});
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("actsw-home"), now: () => clock, taskStore: flakyTaskStore,
	});
	const boss = "as-boss", worker = "as-worker", other = "as-other";
	for (const id of [boss, worker, other]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "actsw", teamRoot: dir("actsw-root") }, boss);
	for (const role of ["worker", "other"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "other", other, boss);
	const env = { core: rt.core, taskStore: flakyTaskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const start = await runTaskAction({ ...env, args: { action: "start", team: "actsw", role: "worker", brief: "activity atomic append" }, caller: boss });
	const taskFile = tasksV2FilePath(team.teamRoot);
	const before = fs.readFileSync(taskFile, "utf8");
	const parseOk = (text) => { try { return parseTaskEvents(text); } catch { return null; } };
	const otherFollowupsBefore = host.live.get(other).followups.length;
	// (1) short write returning normally on activity
	const sendShort = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: flakyTaskStore, args: { team: "actsw", role: "other", message: "short activity" }, sender: worker });
	const afterShort = fs.readFileSync(taskFile, "utf8");
	const parsedShort = parseOk(afterShort);
	// (2) EIO after a partial write on activity
	fault = "eio";
	const sendEio = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: flakyTaskStore, args: { team: "actsw", role: "other", message: "eio activity" }, sender: worker });
	const afterEio = fs.readFileSync(taskFile, "utf8");
	const parsedEio = parseOk(afterEio);
	const otherAfterFaults = host.live.get(other).followups.length;
	// (3) normal activity after clock advance updates lastActiveAt; then done still succeeds
	fault = "none";
	clock += 5 * 60_000;
	const sendOk = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: flakyTaskStore, args: { team: "actsw", role: "other", message: "normal activity" }, sender: worker });
	const afterOk = fs.readFileSync(taskFile, "utf8");
	const parsedOk = parseOk(afterOk);
	const tActivity = parsedOk?.tasks.find((task) => task.taskId === start.taskId);
	const done = await runTaskAction({ ...env, args: { action: "done", team: "actsw", taskId: start.taskId, result: "done after activity faults" }, caller: worker });
	const parsedDone = parseOk(fs.readFileSync(taskFile, "utf8"));
	const tDone = parsedDone?.tasks.find((task) => task.taskId === start.taskId);
	check("v2-task-activity-shortwrite-safe: 任务日志改原子提交（tmp+全字节校验+fsync+close+rename）——仅 activity 事件写入 hook 短写 23 B 且正常返回 / 写前缀后抛 EIO：activity 记录失败被 send 降级忽略（send 仍 delivered、目标照常 followup），原 tasks-v2.jsonl 字节不变（无半行、parser 仍合法、任务仍 open、listOpen 正常）；allow 后正常 activity 更新 lastActiveAt（持久）；随后 done 成功、日志合法含 activity+done", 
		parsedShort !== null && afterShort === before && parsedShort.tasks[0].status === "open" && parsedShort.events.filter((event) => event.type === "activity").length === 0
			&& sendShort.ok === true && sendShort.delivered === 1
			&& parsedEio !== null && afterEio === before && parsedEio.tasks[0].status === "open" && parsedEio.events.filter((event) => event.type === "activity").length === 0
			&& sendEio.ok === true && sendEio.delivered === 1 && otherAfterFaults === otherFollowupsBefore + 2
			&& sendOk.ok === true && parsedOk !== null && tActivity?.lastActiveAt === new Date(clock).toISOString() && parsedOk.events.filter((event) => event.type === "activity").length === 1
			&& done.ok === true && parsedDone !== null && tDone?.status === "done" && parsedDone.events.filter((event) => event.type === "activity").length === 1 && parsedDone.events.filter((event) => event.type === "done").length === 1 && parsedDone.events.at(-1)?.type === "delivery");
}
// ---------------------------------------------------------------------------
// 9) Step 3a watchdog: transient listOpen error must preserve per-team dedup state
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_980_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("wdl-home"), now: () => clock, watchdogMinutes: 10, watchdogGraceMs: 0, watchdogPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "wdl-boss", worker = "wdl-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "wdl", teamRoot: dir("wdl-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const start = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "wdl", role: "worker", brief: "transient list error" }, caller: boss });
	const startedMs = Date.parse(start.task.startedAt);
	let failOnce = false;
	const flakyListStore = {
		...rt.taskStore,
		listOpen(teamArg) {
			if (failOnce) {
				failOnce = false;
				throw Object.assign(new Error("EIO: injected transient listOpen failure"), { code: "EIO" });
			}
			return rt.taskStore.listOpen(teamArg);
		},
	};
	const wd = createTaskWatchdog({
		core: rt.core, taskStore: flakyListStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery,
		now: () => clock, minutes: 10, graceMs: 0, pollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	await wd.start();
	clock = startedMs + 10 * 60_000;
	await wd.tick();
	const bossAfterR1 = host.live.get(boss).followups.length;
	const r1 = wd.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	failOnce = true;
	await wd.tick();
	const bossAfterError = host.live.get(boss).followups.length;
	const rErr = wd.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	const tickError = wd.lastTickError;
	await wd.tick();
	const bossAfterRecoverSameCycle = host.live.get(boss).followups.length;
	const rRecover = wd.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	const tickErrorAfterRecover = wd.lastTickError;
	clock = startedMs + 20 * 60_000;
	await wd.tick();
	const bossAfterR2 = host.live.get(boss).followups.length;
	const msgR2 = host.live.get(boss).followups.at(-1)?.content?.[0]?.text ?? "";
	const r2 = wd.readingsFor(team.id).find((entry) => entry.taskId === start.taskId);
	check("v2-watchdog-transient-list-error: 首次成功提醒后 taskStore.listOpen 瞬时 EIO 一次 → tick 记录 lastTickError 但保留该队旧 state/readings（reminderCount=1、lastRemindedCycle 不丢）；同周期同一时钟恢复 tick 不重复提醒（boss 仍 1 条、计数仍 1、无新消息）；下一周期边界（+20min）正常第 2 次提醒（boss 2 条、reminderCount=2、正文第 2 次、lastTickError 清空）", 
		bossAfterR1 === 1 && r1?.reminderCount === 1
			&& bossAfterError === 1 && rErr?.reminderCount === 1 && rErr?.lastReminderAt === new Date(startedMs + 10 * 60_000).toISOString() && typeof tickError === "string" && tickError.includes("EIO")
			&& bossAfterRecoverSameCycle === 1 && rRecover?.reminderCount === 1 && rRecover?.lastReminderAt === new Date(startedMs + 10 * 60_000).toISOString() && tickErrorAfterRecover === null
			&& bossAfterR2 === 2 && msgR2.includes("提醒次数：第 2 次") && r2?.reminderCount === 2);
}

// ---------------------------------------------------------------------------
// 10) Step 3a strict ISO timestamps: task/activity/handoff reject loose date strings
// ---------------------------------------------------------------------------
{
	const startEvt = { seq: 1, type: "start", taskId: "t-1", teamId: "tid", team: "t", assigneeRole: "w", assigneeSessionId: "s-w", startedAt: "2027-01-02T00:00:00.000Z", brief: "b" };
	const actEvt = { seq: 2, type: "activity", taskId: "t-1", teamId: "tid", sessionId: "s-w", at: "2027-01-02T00:05:00.000Z" };
	const taskText = (events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
	const taskCode = (events) => { try { parseTaskEvents(taskText(events)); return "resolved"; } catch (error) { return error?.code; } };
	const badStart = taskCode([{ ...startEvt, startedAt: "1/1/2099" }]);
	const badActLoose = taskCode([startEvt, { ...actEvt, at: "1/1/2099" }]);
	const badActNoTz = taskCode([startEvt, { ...actEvt, at: "2027-01-02T00:05:00" }]);
	const badActSpace = taskCode([startEvt, { ...actEvt, at: "2027-01-02 00:05:00Z" }]);
	const goodTaskNoMs = taskCode([{ ...startEvt, startedAt: "2027-01-02T00:00:00Z" }, { ...actEvt, at: "2027-01-02T00:05:00Z" }]);
	const parsedTask = parseTaskEvents(taskText([startEvt, actEvt]));
	const handoffEvt = { seq: 1, type: "submit", handoffId: "h-1", version: 1, teamId: "tid", team: "t", role: "r", authorSessionId: "s", submittedAt: "2099-01-01T00:00:00.000Z", digest: "a".repeat(64), fileName: "handoff-h-1-v1.md" };
	const handoffCode = (event) => { try { parseHandoffEvents(JSON.stringify(event) + "\n"); return "resolved"; } catch (error) { return error?.code; } };
	const badHandoffLoose = handoffCode({ ...handoffEvt, submittedAt: "1/1/2099" });
	const badHandoffNoTz = handoffCode({ ...handoffEvt, submittedAt: "2099-01-01T00:00:00" });
	const goodHandoff = handoffCode(handoffEvt);
	check("v2-strict-iso-task-handoff: 严格完整 ISO8601（YYYY-MM-DDTHH:mm:ss(.fraction)?(Z|±HH:MM)）——task start.startedAt 的 '1/1/2099'、activity.at 的 '1/1/2099'/缺时区/非标准空格格式均 tasks-v2-corrupt（合法无毫秒 ISO 通过、task 解析正常）；handoff submit.submittedAt 的同类非标准/缺时区→handoff-corrupt（完整 ISO 通过）", 
		badStart === "tasks-v2-corrupt" && badActLoose === "tasks-v2-corrupt" && badActNoTz === "tasks-v2-corrupt" && badActSpace === "tasks-v2-corrupt"
			&& goodTaskNoMs === "resolved" && parsedTask.tasks[0].lastActiveAt === actEvt.at
			&& badHandoffLoose === "handoff-corrupt" && badHandoffNoTz === "handoff-corrupt" && goodHandoff === "resolved");
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nV2 TASK/HANDOFF TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) {
	for (const f of failed) console.log("FAIL:", f.label);
	process.exitCode = 1;
}
