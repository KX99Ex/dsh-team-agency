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
import { parseHandoffEvents, handoffTemplatePath, handoffLogFile, handoffDir, HANDOFF_HARD_SECTIONS, HANDOFF_SOFT_SECTIONS } from "../lib/v2/handoff-store.js";
import { runHandoffAction, formatHandoffResult, parseHandoffSections } from "../lib/v2/handoff-tools.js";
import { runStatus, formatStatusResult } from "../lib/v2/status.js";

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
		ctx.emit({ type: "start", taskId: "t-1", team: "legacyteam", assigneeRole: "w", assigneeSessionId: "s-1", startedAt: "2027-01-02T00:00:00.000Z", brief: trickyBrief });
		ctx.emit({ type: "delivery", taskId: "t-1", purpose: "assign", at: "2027-01-02T00:00:01.000Z", outcome: "delivered", mode: "followup" });
		ctx.emit({ type: "done", taskId: "t-1", sessionId: "s-1", at: "2027-01-02T00:00:02.000Z", result: trickyResult });
		return null;
	});
	const raw = fs.readFileSync(tasksV2FilePath(root), "utf8");
	const lines = raw.slice(0, -1).split("\n");
	const parsed = parseTaskEvents(raw);
	check("v2-task-store-encoding: tasks-v2.jsonl append-only（每事件一行 JSON，seq 1..N，新编号 t-1 起）；brief/result 含换行/引号/伪事件行/分隔符/超长文本/CRLF 精确往返（确定性 JSON 转义，不产生伪事件）；旧 tasks.md 未读未改，旧 t-99 不进入新编号",
		lines.length === 3 && parsed.events.length === 3 && parsed.tasks.length === 1 && parsed.tasks[0].taskId === "t-1" && parsed.tasks[0].brief === trickyBrief && parsed.tasks[0].result === trickyResult
			&& parsed.tasks[0].status === "done" && parsed.nextTaskNumber === 2 && parsed.events.map((e) => e.seq).join(",") === "1,2,3"
			&& parsed.events[0].type === "start" && parsed.events[1].type === "delivery" && parsed.events[2].type === "done"
			&& fs.readFileSync(legacy, "utf8") === "- t-99 done legacy sentinel\n" && TASKS_V2_FILENAME === "tasks-v2.jsonl");

	const eventLines = parsed.events.map((e) => JSON.stringify(e));
	const corrupt = (label, text) => { try { parseTaskEvents(text); return `${label}:resolved`; } catch (error) { return error?.code === "tasks-v2-corrupt" ? "ok" : `${label}:${error?.code}`; } };
	const start2SameRole = { seq: 2, type: "start", taskId: "t-2", team: "legacyteam", assigneeRole: "w", assigneeSessionId: "s-2", startedAt: "2027-01-02T00:00:03.000Z", brief: "second" };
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
	];
	check("v2-task-store-corrupt: 损坏 fail-closed（tasks-v2-corrupt）不猜——缺末尾换行/空行/伪事件行/seq 缺口/未知类型/重复终态/同角色双 open/task 号跳号/done 非绑定 session/未知字段 全部拒绝解析",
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

	const verifyLive = await verifyAssigneeUnavailable({ agents: { get: () => ({ id: "s-live" }) }, sessionQuery: {} }, "s-live");
	const verifyCold = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => ({ [Symbol.dispose]() {} }) } }, "s-cold");
	const verifyMissing = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { const error = new Error("not found"); error.name = "SessionPersistenceNotFoundError"; throw error; } } }, "s-missing");
	const verifyCorrupt = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { const error = new Error("corrupt"); error.name = "SessionPersistenceCorruptionError"; throw error; } } }, "s-corrupt");
	const verifyReadErr = await verifyAssigneeUnavailable({ agents: { get: () => undefined }, sessionQuery: { observeSession: async () => { throw Object.assign(new Error("io error"), { name: "Error" }); } } }, "s-readerr");
	const verifyNoHost = await verifyAssigneeUnavailable({ agents: {}, sessionQuery: {} }, "s-x");
	check("v2-task-abandon-evidence-classification: 宿主核实分类——live 不合格(assignee-live)；冷可读不合格(assignee-exists)；NotFound eligible(assignee-missing/session-not-found)；Corruption eligible(assignee-unrecoverable)；其他读取错误 eligible(assignee-unreadable)；缺宿主能力不合格(cannot-verify)",
		verifyLive.eligible === false && verifyLive.reason === "assignee-live" && verifyCold.eligible === false && verifyCold.reason === "assignee-exists"
			&& verifyMissing.eligible === true && verifyMissing.reason === "assignee-missing" && verifyMissing.code === "session-not-found"
			&& verifyCorrupt.eligible === true && verifyCorrupt.reason === "assignee-unrecoverable" && verifyCorrupt.code === "session-corrupt"
			&& verifyReadErr.eligible === true && verifyReadErr.reason === "assignee-unreadable" && verifyReadErr.code === "session-read-error"
			&& verifyNoHost.eligible === false && verifyNoHost.reason === "cannot-verify");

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
	check("v2-task-done-abandon-race: done 与原 assignee 的 abandon 核实并发（宿主无 live、observe NotFound）→ 锁内只有一个终态生效；文件仅 1 条终态事件（done 或 abandon），另一调用被明确拒绝（task-already-done / task-already-abandoned / task-abandoned），任务终态与胜者一致；racer 角色/团队锁释放",
		startRace.error?.code === "role-vacant" && startRace2Host === racerSession && doneRace.ok === true && doneRace.status === "open" && oneWon
			&& terminalEvents.length === 1 && raceTask.status === (doneR.ok === true ? "done" : "abandoned")
			&& (await rt.core.clearRole(team.id, "racer", boss)).ok !== false);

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
// 3) handoff: template, submit hard-section validation/version, deliver bind/notify, read ack/permissions, tamper fail-closed
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "s-boss", oldMember = "s-old", newMember = "s-new", other = "s-other", badNew = "s-badnew";
	for (const id of [boss, oldMember, newMember, other, badNew]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.live.get(badNew).session.header.cwd = path.join(ROOT, "missing-badnew-ws");
	const team = await rt.core.createTeam({ name: "hand", teamRoot: dir("hand-root") }, boss);
	for (const role of ["old", "new", "other", "badnew", "vacant-role"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "old", oldMember, boss);
	await rt.core.setRole(team.id, "new", newMember, boss);
	await rt.core.setRole(team.id, "other", other, boss);
	await rt.core.setRole(team.id, "badnew", badNew, boss);
	const legacyHandoff = path.join(team.teamRoot, "handoff-old-legacy.md");
	fs.writeFileSync(legacyHandoff, "old handoff sentinel\n");
	const handoff = (args, who = boss) => runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, delivery: rt.delivery, args: { team: "hand", ...args }, caller: who });
	const v1 = ["# Handoff v1", "## mission", "使命：保持服务稳定", "## in-flight", "在飞：任务 A", "## commitments", "承诺：周五交付", "## unknowns", "未知：依赖 X", "## task-and-goal", "任务：完成迁移", "## first-actions", "先读文档", "## team-map", "old→new", "## conventions", "中文沟通"].join("\n");
	const v2 = v1.replace("# Handoff v1", "# Handoff v2").replace("任务：完成迁移", "任务：完成迁移 v2") + "\n补充：换行与 | 分隔符 --- 安全";
	const v3 = v2.replace("# Handoff v2", "# Handoff v3").replace("任务：完成迁移 v2", "任务：完成迁移 v3") + "\n第三版";
	const hardOnly = ["## mission", "m", "## in-flight", "i", "## commitments", "c", "## unknowns", "u", "## task-and-goal", "t"].join("\n");

	// validations (zero write)
	const wrongIncumbent = await handoff({ action: "submit", role: "old", content: v1 }, newMember);
	const missingSections = await handoff({ action: "submit", role: "old", content: "## mission\n只有使命\n## in-flight\n在飞" }, oldMember);
	const emptySections = await handoff({ action: "submit", role: "old", content: "## mission\n<!-- only comment -->\n## in-flight\n\n## commitments\nc\n## unknowns\nu\n## task-and-goal\nt" }, oldMember);
	const parsedHardOnly = parseHandoffSections(hardOnly);
	check("v2-handoff-submit-validation: 非该角色现任 submit → not-role-incumbent；缺硬节 → invalid-handoff（列出缺失）；硬节仅空/仅注释 → invalid-handoff（列出空节）；违规均不创建 handoff 日志/内容/模板；5 硬节齐全、软节可省略 → 解析 ok、softPresent 空",
		wrongIncumbent.error?.code === "not-role-incumbent" && missingSections.error?.code === "invalid-handoff" && missingSections.missing?.includes("commitments") && missingSections.missing?.includes("task-and-goal")
			&& emptySections.error?.code === "invalid-handoff" && emptySections.empty?.includes("mission") && emptySections.empty?.includes("in-flight")
			&& !fs.existsSync(handoffLogFile(team.teamRoot)) && !fs.existsSync(handoffTemplatePath(team.teamRoot))
			&& parsedHardOnly.ok === true && parsedHardOnly.softPresent.length === 0 && HANDOFF_HARD_SECTIONS.length === 5 && HANDOFF_SOFT_SECTIONS.length === 3);

	const s1 = await handoff({ action: "submit", role: "old", content: v1 }, oldMember);
	const template = fs.readFileSync(handoffTemplatePath(team.teamRoot), "utf8");
	const v1File = path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md");
	check("v2-handoff-submit: 角色现任提交合法 5 硬节+3 软节 → ok true，handoffId=h-1、version=1、digest=sha256(content)；reference/handoff-template.md 已创建（含 5 硬节与 3 软节标题）；内容文件 handoff/handoff-h-1-v1.md 与原文逐字一致；元数据 log 记录 submit；旧 handoff-*.md 未改且未被读",
		s1.ok === true && s1.handoffId === "h-1" && s1.version === 1 && s1.digest === sha256(v1) && s1.softPresent.join(",") === "first-actions,team-map,conventions"
			&& HANDOFF_HARD_SECTIONS.every((name) => template.includes(`## ${name}`)) && HANDOFF_SOFT_SECTIONS.every((name) => template.includes(`## ${name}`))
			&& fs.existsSync(v1File) && fs.readFileSync(v1File, "utf8") === v1 && fs.readFileSync(legacyHandoff, "utf8") === "old handoff sentinel\n"
			&& parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8")).events.length === 1);

	const sOther = await handoff({ action: "submit", role: "other", content: hardOnly }, other);
	const s2 = await handoff({ action: "submit", role: "old", content: v2 }, oldMember);
	const stateAfterV2 = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	check("v2-handoff-version: 仅硬节（无软节）submit by role other → 新 handoffId h-2 v1 ok；同一 team/role 再次 submit → 同 handoffId h-1、version=2、新 digest、保留 v1 内容文件；元数据记录两版 submit；h-1/h-2 编号从 1 起连续",
		sOther.ok === true && sOther.handoffId === "h-2" && sOther.version === 1 && sOther.softPresent.length === 0
			&& s2.ok === true && s2.handoffId === "h-1" && s2.version === 2 && s2.digest === sha256(v2) && s2.digest !== s1.digest
			&& fs.existsSync(v1File) && fs.readFileSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md"), "utf8") === v2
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
	check("v2-handoff-deliver: coordinator deliver h-1 targetRole new → ok true、绑定最新版本 version=2、targetSessionId=s-new、targetRole=new；delivery 通知 s-new（followup；正文含 handoff h-1、v2、团队 hand、请调用 team_agency_handoff action=read）；日志追加 deliver(outcome=delivered)；软门说明在通知中",
		d1.ok === true && d1.action === "deliver" && d1.handoffId === "h-1" && d1.version === 2 && d1.targetRole === "new" && d1.targetSessionId === newMember && d1.notification.status === "delivered"
			&& host.live.get(newMember).followups.length === followupsBeforeDeliver + 1 && noticeMsg.includes("handoff h-1") && noticeMsg.includes("v2") && noticeMsg.includes("团队 hand") && noticeMsg.includes("team_agency_handoff action=read") && noticeMsg.includes("软门")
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
	check("v2-handoff-read-permission: read h-1 非绑定目标——coordinator/原作者/被绑定到其它 handoff 的成员均 forbidden（coordinator 不可读除非自身为绑定目标）；other 可读自己绑定的 h-2 v1（正文=hardOnly）",
		readByCoordinator.error?.code === "forbidden" && readByOldAuthor.error?.code === "forbidden" && readByOtherNotBound.error?.code === "forbidden"
			&& readByOtherOwn.ok === true && readByOtherOwn.version === 1 && readByOtherOwn.content === hardOnly && readByOtherOwn.ack.version === 1);

	const read1 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const read2 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const logAfterReads = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const h1Reads = logAfterReads.events.filter((e) => e.type === "read" && e.handoffId === "h-1" && e.readerSessionId === newMember);
	const readText = formatHandoffResult(read1);
	check("v2-handoff-read-ack: 绑定目标 s-new read h-1 → ok、正文=v2 原文、metadata version=2/digest/author/role/targetSessionId/targetRole=binding；记录 ack（version=2、reader=s-new、ackedAt ISO）；再次 read 再记 ack（日志 2 条 read）；文本含正文、元数据与软门 ack 说明",
		read1.ok === true && read1.handoffId === "h-1" && read1.version === 2 && read1.content === v2 && read1.metadata.version === 2 && read1.metadata.digest === sha256(v2) && read1.metadata.authorSessionId === oldMember
			&& read1.metadata.targetSessionId === newMember && read1.metadata.targetRole === "new" && read1.metadata.deliveredBy === boss
			&& read1.ack.version === 2 && read1.ack.readerSessionId === newMember && !Number.isNaN(Date.parse(read1.ack.ackedAt))
			&& read2.ok === true && read2.ack.version === 2 && h1Reads.length === 2 && readText.includes(read1.content) && readText.includes(`version=v${2}`) && readText.includes("软门"));

	// bound version + resubmit v3
	const s3 = await handoff({ action: "submit", role: "old", content: v3 }, oldMember);
	const readBoundV2 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	const d3 = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "new" }, boss);
	const readBoundV3 = await handoff({ action: "read", handoffId: "h-1" }, newMember);
	check("v2-handoff-bound-version: 重新 submit v3（h-1 version=3）后未重新 deliver：目标仍绑定 v2 → read 返回 v2 内容/ack version=2；再次 deliver（绑定最新 v3）后 read 返回 v3 内容/ack version=3；旧版本文件均保留",
		s3.ok === true && s3.handoffId === "h-1" && s3.version === 3 && s3.digest === sha256(v3)
			&& readBoundV2.ok === true && readBoundV2.version === 2 && readBoundV2.content === v2 && readBoundV2.ack.version === 2
			&& d3.ok === true && d3.version === 3 && readBoundV3.ok === true && readBoundV3.version === 3 && readBoundV3.content === v3 && readBoundV3.ack.version === 3
			&& fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v1.md")) && fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v2.md")) && fs.existsSync(path.join(handoffDir(team.teamRoot), "handoff-h-1-v3.md")));

	// notification failure: binding still recorded, deliver returns ok:false delivery-failed; target can still read
	const badDeliver = await handoff({ action: "deliver", handoffId: "h-1", targetRole: "badnew" }, boss);
	const badState = parseHandoffEvents(fs.readFileSync(handoffLogFile(team.teamRoot), "utf8"));
	const badBind = badState.handoffs.find((h) => h.handoffId === "h-1").deliveries.at(-1);
	const badRead = await handoff({ action: "read", handoffId: "h-1" }, badNew);
	check("v2-handoff-deliver-notify-failure: deliver 到 cwd 缺失目标 → 通知 refused workspace-unavailable，返回 ok:false delivery-failed，但绑定已记录（deliver 事件 outcome=refused、版本/目标保留）；目标仍为绑定目标可 read（得绑定 v3 内容并记 ack）",
		badDeliver.ok === false && badDeliver.error.code === "delivery-failed" && badDeliver.outcome === "refused" && badDeliver.version === 3 && badDeliver.targetSessionId === badNew
			&& badBind?.outcome === "refused" && badBind.reason === "workspace-unavailable" && badRead.ok === true && badRead.version === 3 && badRead.content === v3);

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

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nV2 TASK/HANDOFF TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) {
	for (const f of failed) console.log("FAIL:", f.label);
	process.exitCode = 1;
}
