// 0.10.2 Step 2a — v2 tools contract tests (delivery + send/phone/roster/team/summon/status).
// Real new-file stores under a temp task root; host agents/sessionQuery/workspace/presets
// are in-process stubs. No live sessions, no old policy/lifecycle reads or writes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../lib/index.js";
import { createV2Runtime, applyV2, resolveV2Home, buildV2ToolDefinitions } from "../lib/v2/plugin.js";
import { createAuthV2Store, authV2FilePath, isAuthorizedByGrants } from "../lib/v2/auth-v2.js";
import { runSend, formatSendResult } from "../lib/v2/send.js";
import { runPhone, formatPhoneResult, parsePhoneAnswer, PHONE_AUTH_OPTIONS } from "../lib/v2/phone.js";
import { runRosterGet, runRosterSessions, formatRosterGet, formatRosterSessions } from "../lib/v2/roster.js";
import { runTeamAction, parseTeamDeleteAnswer, TEAM_DELETE_DIALOG_ID } from "../lib/v2/team-admin.js";
import { runSummonV2 } from "../lib/v2/summon.js";
import { runStatus, formatStatusResult, v2HelpText } from "../lib/v2/status.js";
import { createDutySnapshotStore, createRoleDutyInjector, parseDutySnapshots, dutySnapshotsFilePath } from "../lib/v2/duty.js";
import { runTaskAction } from "../lib/v2/task-tools.js";
import { runHandoffAction } from "../lib/v2/handoff-tools.js";
import { parseBlockState, blocksV2FilePath } from "../lib/v2/block-store.js";
import { createContextWatcher, computeContextThresholds, resolveCompactionPolicy, DEFAULT_CONTEXT_THRESHOLD_PERCENT, DEFAULT_COMPACTION_RATIO, DEFAULT_COMPACTION_HEADROOM_TOKENS } from "../lib/v2/context-watch.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2tools-"));
const DEFAULT_CWD = path.join(ROOT, "default-cwd");
fs.mkdirSync(DEFAULT_CWD, { recursive: true });
let dirSeq = 0;
function dir(name) { const p = path.join(ROOT, `${name}-${++dirSeq}`); fs.mkdirSync(p, { recursive: true }); return p; }
const isErrorCode = (promise, code) => promise.then(() => ({ ok: false, code: "resolved" }), (error) => ({ ok: error?.code === code, code: error?.code, message: error?.message }));

function makeAgent(id, status = "idle") {
	return {
		id, status,
		session: { id, header: { id, cwd: DEFAULT_CWD, agentPreset: "standard", createdAt: 1_800_000_000_000 } },
		steers: [], followups: [],
		steer(message) { this.steers.push(message); },
		followup(message) { this.followups.push(message); },
	};
}

function makeHost(options = {}) {
	const live = new Map();
	const resumeCalls = [];
	const createCalls = [];
	const mounted = [];
	const disposed = [];
	const records = [];
	const observations = options.observations ?? new Map();
	const titles = options.titles ?? new Map();
	const resumeHooks = new Map();
	const resumeFailures = new Map();
	const createHooks = [];
	const attached = [];
	const renamed = [];
	const workspaces = new Map();
	let createSeq = 0;
	let resumeDelayMs = 0;
	const agents = {
		get(id) { return live.get(id); },
		async resume(opts) {
			resumeCalls.push(opts);
			const id = opts.resumeSessionId;
			if (resumeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, resumeDelayMs));
			const hook = resumeHooks.get(id);
			if (hook) await hook(opts);
			const failure = resumeFailures.get(id);
			if (failure) throw failure;
			if (live.has(id)) {
				const error = new Error(`session "${id}" is already owned by an active write handle`);
				error.name = "SessionAlreadyOwnedError";
				throw error;
			}
			const agent = makeAgent(id, "idle");
			if (typeof opts.setup === "function") await opts.setup({});
			live.set(id, agent);
			return { agent };
		},
		async create(opts) {
			createCalls.push(opts);
			for (const hookFn of createHooks) await hookFn(opts);
			createSeq += 1;
			const id = options.createId?.(createSeq) ?? `session-v2-created-${createSeq}`;
			const agent = makeAgent(id, "idle");
			agent.session.header.agentPreset = opts.meta?.agentPreset ?? "standard";
			agent.session.header.cwd = opts.meta?.cwd ?? "";
			if (typeof opts.setup === "function") await opts.setup({});
			live.set(id, agent);
			return { agent };
		},
	};
	const sessionQuery = {
		async listSessions() {
			if (typeof options.listSessions === "function") return options.listSessions();
			return records.map((record) => ({ ...record, live: live.has(record.header.id) }));
		},
		async readTitle(id) {
			const value = titles.get(id);
			if (value instanceof Error) throw value;
			return value ?? null;
		},
		async observeSession(id, opts) {
			const obs = observations.get(id);
			if (obs === undefined) {
				const error = new Error(`session "${id}" not found`);
				error.name = "SessionPersistenceNotFoundError";
				throw error;
			}
			if (obs instanceof Error) throw obs;
			return {
				header: obs.header ?? { id, createdAt: 1_800_000_000_000, cwd: DEFAULT_CWD, agentPreset: "standard" },
				projections: obs.projections ?? { values: obs.values ?? {} },
				[Symbol.dispose]() { disposed.push(id); },
			};
		},
	};
	for (const [id, ws] of options.workspaces ?? []) workspaces.set(id, ws);
	function addWorkspace(id, mainDirectory, envId = `env-${id}`) {
		const ws = {
			id, defaultEnvironmentId: envId, mainDirectory,
			async attachSession(sessionId) { attached.push({ workspaceId: id, sessionId }); },
		};
		workspaces.set(id, ws);
		return ws;
	}
	const services = {
		agentPresets: { async resolve(id) { return { id: id ?? "standard" }; }, async mount(_agentCtx, presetId) { mounted.push(presetId); } },
		agentDefaultModel: { currentSelection: () => ({ provider: "prov-default", model: "model-default" }) },
		workspaceRegistry: {
			get(id) { return workspaces.get(id); },
			environments: { mainDirectory(envId) { for (const ws of workspaces.values()) if (ws.defaultEnvironmentId === envId) return ws.mainDirectory; return undefined; } },
		},
		sessionTitle: { rename(session, title) { renamed.push({ sessionId: session?.id, title }); } },
		userQuestions: options.userQuestions ?? { ask: async () => ({ answers: [] }) },
		...options.services,
	};
	function addRecord(id, extra = {}) {
		const record = { header: { id, createdAt: 1_800_000_000_000, cwd: DEFAULT_CWD, agentPreset: "standard", origin: null, parentSession: null, delegationDepth: 0, ...extra.header }, live: extra.live === true, persisted: true, ...(extra.record ?? {}) };
		records.push(record);
		return record;
	}
	function observe(id, values = {}, header = {}) {
		observations.set(id, { header: { id, createdAt: 1_800_000_000_000, cwd: DEFAULT_CWD, agentPreset: "standard", ...header }, projections: { values: { agentPreset: "standard", modelSelection: { lastUsed: { provider: "prov-observed", model: "model-observed" } }, ...values } } });
		return observations.get(id);
	}
	return {
		agents, sessionQuery, services, live, resumeCalls, createCalls, mounted, disposed, records, observations, titles, resumeHooks, resumeFailures, createHooks, attached, renamed, workspaces, addWorkspace, addRecord, observe,
		setResumeDelay(ms) { resumeDelayMs = ms; },
	};
}

function makeRuntime(host, extra = {}) {
	return createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: extra.home ?? dir("home"),
		now: extra.now ?? (() => 1_800_000_000_000),
		...(extra.clock ? { now: extra.clock } : {}),
		...(extra.confirmTimeoutMs === undefined ? {} : { confirmTimeoutMs: extra.confirmTimeoutMs }),
		...(extra.core === undefined ? {} : { core: extra.core }),
	});
}

function teamFormUserQuestions(name, teamRoot, mode = "compact") {
	return {
		ask: async (request) => ({
			answers: (request?.questions ?? []).map((q) => {
				if (q.id === "team-agency-v2-create-name") return { id: q.id, selected: [], custom: name };
				if (q.id === "team-agency-v2-create-root") return { id: q.id, selected: [], custom: teamRoot };
				if (q.id === "team-agency-v2-create-mode") return { id: q.id, selected: [mode] };
				return { id: q.id, selected: [] };
			}),
		}),
	};
}
function teamForm(name, teamRoot, mode = "compact") {
	return { userQuestions: teamFormUserQuestions(name, teamRoot, mode) };
}

function answerFor(selected, calls) {
	return async (request) => {
		calls.push(request);
		return { answers: [{ id: request?.questions?.[0]?.id, selected: Array.isArray(selected) ? selected : [selected] }] };
	};
}

// ---------------------------------------------------------------------------
// 1) default entry: v2 is always active (no TEAM_AGENCY_V2); apply registers only
//    the eight v2 tools and creates no old policy/lifecycle files.
// ---------------------------------------------------------------------------
{
	check("v2-entry-default: 默认无 env 即 v2（不再读取 TEAM_AGENCY_V2）；resolveV2Home 走 DSH_HOME/team-agency，其次 homedir/.dsh/team-agency",
		resolveV2Home({ env: { DSH_HOME: "D:\\X" } }) === path.join("D:\\X", "team-agency")
			&& resolveV2Home({ env: {}, homedir: () => "D:\\Home" }) === path.join("D:\\Home", ".dsh", "team-agency"));
	const host = makeHost();
	const home = dir("default-home");
	const plugRoot = dir("plug-root");
	const services = { ...host.services, userQuestions: teamFormUserQuestions("plug", plugRoot, "compact") };
	const registered = [];
	const disposers = [];
	const ctx = {
		agents: host.agents, sessionQuery: host.sessionQuery,
		get: (name) => (name === "userQuestions" ? services.userQuestions : host.services[name]),
		effect(fn, label) { const dispose = fn(); disposers.push({ label, dispose }); return () => { if (typeof dispose === "function") dispose(); }; },
		tools: { register(definition) { registered.push(definition); return () => {}; } },
		logger: { warn() {} },
	};
	const oldFlag = process.env.TEAM_AGENCY_V2;
	const oldHome = process.env.DSH_HOME;
	delete process.env.TEAM_AGENCY_V2;
	process.env.DSH_HOME = home;
	try {
		await apply(ctx);
	} finally {
		if (oldFlag === undefined) delete process.env.TEAM_AGENCY_V2; else process.env.TEAM_AGENCY_V2 = oldFlag;
		if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
	}
	const names = registered.map((d) => d.name).sort();
	const expected = ["team_agency_handoff", "team_agency_phone", "team_agency_roster", "team_agency_send", "team_agency_status", "team_agency_summon", "team_agency_task", "team_agency_team"];
	check("v2-entry-apply-surface: 默认（无 TEAM_AGENCY_V2）apply 只注册八个 v2 工具（send/phone/roster/team/summon/status/task/handoff；旧工具如 team_agency_rotate/recover/block/alerting 不存在）；不创建旧 policy.json / lifecycle.json",
		JSON.stringify(names) === JSON.stringify(expected)
			&& !registered.some((d) => /rotate|recover|forensics|alert|team_session|agent_team/.test(d.name))
			&& !fs.existsSync(path.join(home, "team-agency", "policy.json"))
			&& !fs.existsSync(path.join(home, "team-agency", "lifecycle.json")));
	// smoke through the registered tool definitions (v2 surface end-to-end; create uses the host form)
	const tool = (name) => registered.find((d) => d.name === name);
	const liveAgent = makeAgent("s-caller", "idle");
	host.live.set("s-caller", liveAgent);
	host.addRecord("s-caller");
	host.addRecord("s-worker");
	host.live.set("s-worker", makeAgent("s-worker", "idle"));
	const exec = { agent: liveAgent, signal: undefined };
	const created = await tool("team_agency_team").execute({ action: "create", team: "plug", teamRoot: plugRoot }, exec);
	const addRole = await tool("team_agency_team").execute({ action: "add-role", team: "plug", role: "worker" }, exec);
	const setRole = await tool("team_agency_team").execute({ action: "set-role", team: "plug", role: "worker", sessionId: "s-worker" }, exec);
	const sent = await tool("team_agency_send").execute({ team: "plug", role: "worker", message: "through tool" }, exec);
	const help = await tool("team_agency_status").execute({ action: "help" }, exec);
	for (const entry of disposers) { if (typeof entry.dispose === "function") entry.dispose(); }
	check("v2-entry-tool-execute-smoke: 经注册的 v2 工具可走通 create（userQuestions 建队表单）→add-role→set-role→send（worker 收到 relay 消息）；status action=help 返回 v2 帮助；团队数据只落新文件 teams-v2.json（绑定另写 duty 快照 duty-snapshots-v2.json），不创建旧 policy.json",
		typeof created === "string" && created.includes("建队成功") && typeof addRole === "string" && addRole.includes("已添加角色")
			&& typeof setRole === "string" && setRole.includes("已设定角色") && typeof sent === "string" && sent.includes("已投递 1")
			&& host.live.get("s-worker").followups.length === 1 && typeof help === "string" && help.includes("team_agency_send") && help.includes("teams-v2.json")
			&& fs.existsSync(path.join(home, "team-agency", "teams-v2.json")) && fs.existsSync(path.join(home, "team-agency", "duty-snapshots-v2.json")) && !fs.existsSync(path.join(home, "team-agency", "policy.json")));
}

// ---------------------------------------------------------------------------
// 2) send: all/custom topology, multi filter, broadcast, self/vacant, cold wake
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const c = "s-caller";
	host.live.set(c, makeAgent(c, "idle"));
	host.addRecord(c);
	const a = await rt.core.createTeam({ name: "alpha", teamRoot: dir("alpha-root") }, c);
	for (const role of ["worker", "helper", "vacant-role", "cold", "cold2", "cold3", "cold4", "shift"]) await rt.core.addRole(a.id, role, c);
	host.live.set("s-a", makeAgent("s-a", "idle")); host.addRecord("s-a");
	host.live.set("s-b", makeAgent("s-b", "running")); host.addRecord("s-b");
	for (const id of ["s-cold", "s-cold2", "s-cold3", "s-cold4", "s-shift", "s-other"]) host.addRecord(id);
	await rt.core.setRole(a.id, "worker", "s-a", c);
	await rt.core.setRole(a.id, "helper", "s-b", c);
	await rt.core.setRole(a.id, "cold", "s-cold", c);
	await rt.core.setRole(a.id, "cold2", "s-cold2", c);
	await rt.core.setRole(a.id, "cold3", "s-cold3", c);
	await rt.core.setRole(a.id, "cold4", "s-cold4", c);
	await rt.core.setRole(a.id, "shift", "s-shift", c);

	// all topology: coordinator -> worker idle => followup; -> helper running => steer
	const r1 = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "worker", message: "hello worker" }, sender: c });
	const r2 = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "helper", message: "hello helper" }, sender: c });
	const msg1 = host.live.get("s-a").followups[0];
	check("v2-send-all-idle-steer: all 拓扑下 coordinator→worker(idle) 按 followup 投递、→helper(running) 按 steer 投递；返回 {role,sessionId,status:delivered,mode}；relay 消息 source={kind:'agent-message',form:'relay',senderSessionId} 且正文含团队/角色/正文",
		r1.ok === true && r1.delivered === 1 && r1.results[0].status === "delivered" && r1.results[0].role === "worker" && r1.results[0].sessionId === "s-a" && r1.results[0].mode === "followup"
			&& r2.ok === true && r2.results[0].mode === "steer" && r2.results[0].role === "helper" && host.live.get("s-b").steers.length === 1 && host.live.get("s-b").followups.length === 0
			&& msg1?.source?.kind === "agent-message" && msg1?.source?.form === "relay" && msg1?.source?.senderSessionId === c && msg1?.content?.[0]?.text?.includes("团队 alpha") && msg1.content[0].text.includes("来自角色 coordinator") && msg1.content[0].text.includes("hello worker"));
	// member can send to coordinator
	const rMember = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "coordinator", message: "reply from worker" }, sender: "s-a" });
	check("v2-send-member-reply: 普通成员 s-a（现任 worker）可按角色发送给 coordinator；senderSeat 由现任判定", rMember.ok === true && rMember.senderRole === "worker" && rMember.results[0].status === "delivered" && host.live.get(c).followups.length === 1);

	// self / vacant / unknown role
	const beforeA = host.live.get("s-a").followups.length;
	const self = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "worker", message: "self" }, sender: "s-a" });
	const vacant = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "vacant-role", message: "vacant" }, sender: c });
	const ghost = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "resident:worker", message: "old address" }, sender: c });
	check("v2-send-self-vacant-unknown: 自投（同 role/同 session）refused self；vacant 角色 refused vacant；resident:<name>/session id 式寻址按角色不存在 refused role-not-found；均不唤醒不投递",
		self.ok === false && self.results[0].reason === "self" && vacant.ok === false && vacant.results[0].reason === "vacant" && ghost.ok === false && ghost.results[0].reason === "role-not-found"
			&& host.live.get("s-a").followups.length === beforeA && host.resumeCalls.length === 0);

	// multi roles: filter invalid per target, keep legal ones, preserve order, dedupe
	const multi = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", roles: ["worker", "vacant-role", "ghost", "helper", "worker"], message: "multi" }, sender: c });
	const multiSummary = multi.results.map((r) => `${r.role}:${r.status}:${r.reason ?? r.mode}`);
	check("v2-send-multi-filter: roles[] 多选逐目标 refused(reason) 并过滤——vacant/vacant-role、未知 ghost、重复 worker 去重；合法 worker/helper 继续发送，结果保序；不弹确认",
		JSON.stringify(multiSummary) === JSON.stringify(["worker:delivered:followup", "vacant-role:refused:vacant", "ghost:refused:role-not-found", "helper:delivered:steer"])
			&& multi.delivered === 2 && multi.refused === 2 && host.live.get("s-a").followups.at(-1)?.content?.[0]?.text?.includes("multi") && host.live.get("s-b").steers.at(-1)?.content?.[0]?.text?.includes("multi"));

	// broadcast: non-coordinator denied; coordinator hits all incumbent roles except self/vacant
	const broadcastDenied = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "*", message: "nope" }, sender: "s-a" });
	const aBefore = host.live.get("s-a").followups.length;
	const bBefore = host.live.get("s-b").steers.length;
	// temporarily make cold roles vacant so broadcast doesn't wake them (separate cold tests below)
	const broadcast = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "alpha", role: "*", message: "all hands" }, sender: c });
	const broadcastRoles = broadcast.results.map((r) => `${r.role}:${r.status}`).sort();
	check("v2-send-broadcast: role:'*' 非 coordinator（普通成员 s-a）报 broadcast-coordinator-only 零投递；coordinator 广播目标=所有现任非空角色排除自己/coordinator，vacant 不列入；worker/helper 各收到一条；逐目标结果",
		broadcastDenied.ok === false && broadcastDenied.error.code === "broadcast-coordinator-only"
			&& broadcast.ok === true && broadcast.broadcast === true && broadcastRoles.includes("worker:delivered") && broadcastRoles.includes("helper:delivered") && broadcastRoles.some((x) => x.startsWith("cold:")) === true
			&& broadcast.results.some((r) => r.role === "coordinator") === false && broadcast.results.some((r) => r.role === "vacant-role") === false);
	// note: broadcast above intentionally includes cold roles; that also exercises cold wake below. Reset expectations for cold tests using dedicated roles.
	// new clean runtime for cold wake tests (separate store/home, no broadcast interference)
	const host2 = makeHost();
	const rt2 = makeRuntime(host2);
	host2.live.set("c", makeAgent("c", "idle")); host2.addRecord("c");
	const t2 = await rt2.core.createTeam({ name: "coldteam", teamRoot: dir("coldteam-root") }, "c");
	for (const role of ["cold", "cold2", "cold3", "cold4", "shift", "other"]) await rt2.core.addRole(t2.id, role, "c");
	for (const id of ["s-cold", "s-cold2", "s-cold3", "s-small", "s-shift", "s-other-live"]) host2.addRecord(id);
	for (const [role, id] of [["cold", "s-cold"], ["cold2", "s-cold2"], ["cold3", "s-cold3"], ["shift", "s-shift"]]) await rt2.core.setRole(t2.id, role, id, "c");
	host2.live.set("s-small", makeAgent("s-small", "idle"));
	host2.live.set("s-other-live", makeAgent("s-other-live", "idle"));
	await rt2.core.setRole(t2.id, "other", "s-other-live", "c");
	await rt2.core.setRole(t2.id, "cold4", "s-other-missing", "c").catch(() => {});
	// s-other-missing isn't a session? add record and set cold4 properly
	host2.addRecord("s-other-missing-2");
	await rt2.core.setRole(t2.id, "cold4", "s-other-missing-2", "c").catch(() => {});
	host2.observe("s-cold", {}, { cwd: DEFAULT_CWD });
	host2.observe("s-cold2");
	host2.observe("s-cold3");
	host2.observe("s-shift");
	// cold wake: use lastUsed provider/model (not default); mount preset; observation disposed; followup
	const cold = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "cold", message: "wake up" }, sender: "c" });
	const rc = host2.resumeCalls[0];
	check("v2-send-cold-resume: 冷目标按 E1 参数恢复——observeSession(projectionMode:'all') 取 agentPreset/modelSelection.lastUsed（非宿主默认）；agents.resume({resumeSessionId,agentOptions,setup}) 且 setup 挂 preset；observation dispose；恢复后投递 followup",
		cold.ok === true && cold.results[0].status === "delivered" && host2.resumeCalls.length === 1
			&& rc.resumeSessionId === "s-cold" && rc.agentOptions.provider === "prov-observed" && rc.agentOptions.model === "model-observed"
			&& typeof rc.setup === "function" && host2.mounted.includes("standard") && host2.live.get("s-cold").followups.length === 1
			&& host2.disposed.includes("s-cold"));

	// single-flight: two concurrent sends to same cold role => one resume, both delivered
	host2.setResumeDelay(40);
	const beforeResume = host2.resumeCalls.length;
	const [sf1, sf2] = await Promise.all([
		runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "cold2", message: "sf-1" }, sender: "c" }),
		runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "cold2", message: "sf-2" }, sender: "c" }),
	]);
	host2.setResumeDelay(0);
	const cold2Agent = host2.live.get("s-cold2");
	check("v2-send-single-flight: 同一冷会话并发两次 send：delivery.ensureLive 按 sessionId 合并 → agents.resume 仅 1 次，两个调用都投递成功（目标共 2 条 followup）",
		host2.resumeCalls.length - beforeResume === 1 && sf1.ok === true && sf2.ok === true && cold2Agent.followups.length === 2
			&& cold2Agent.followups.map((m) => m.content[0].text).some((t) => t.includes("sf-1")) && cold2Agent.followups.map((m) => m.content[0].text).some((t) => t.includes("sf-2")));

	// SessionAlreadyOwnedError but already live => deliver to live agent (not a failure)
	host2.resumeHooks.set("s-cold3", async () => {
		const agent = makeAgent("s-cold3", "idle");
		host2.live.set("s-cold3", agent);
		const error = new Error('session "s-cold3" is already owned by an active write handle');
		error.name = "SessionAlreadyOwnedError";
		host2.resumeFailures.set("s-cold3", error);
	});
	const owned = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "cold3", message: "owned live" }, sender: "c" });
	check("v2-send-already-owned: resume 抛 SessionAlreadyOwnedError 但 agents.get(id) 已活 → 直接投给 live agent，不算失败（followup 1）",
		owned.ok === true && owned.results[0].status === "delivered" && host2.live.get("s-cold3").followups.length === 1);

	// resume failure: missing observation -> refused, role unchanged, no reassignment, other target still works
	const failRes = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", roles: ["cold4", "other"], message: "fail-over" }, sender: "c" });
	const teamAfterFail = await rt2.core.getTeam(t2.id);
	check("v2-send-resume-failure: 冷目标无会话记录（SessionPersistenceNotFoundError）→ refused session-not-found 并说明 detail；不换人（role 仍原会话）、不自动重试别的会话；同批其他合法目标（coordinator idle）照常投递",
		failRes.results[0].status === "refused" && ["session-not-found", "resume-failed", "resume-params-unavailable"].includes(failRes.results[0].reason)
			&& teamAfterFail.roles.find((r) => r.role === "cold4").current === "s-other-missing-2"
			&& failRes.results[1].role === "other" && failRes.results[1].status === "delivered" && host2.live.get("s-other-live").followups.length === 1);

	// revalidation after wake: role changed during resume => target-changed, no enqueue
	host2.resumeHooks.set("s-shift", async () => {
		// a new session takes over while the old one is being resumed
		host2.live.set("s-new-owner", makeAgent("s-new-owner", "idle"));
		host2.addRecord("s-new-owner");
		await rt2.core.setRole(t2.id, "shift", "s-new-owner", "c");
	});
	const shifted = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "shift", message: "stale target" }, sender: "c" });
	check("v2-send-revalidate-after-wake: 唤醒期间角色现任被换 → 恢复后重验 refused target-changed，不向旧目标入队（恢复出的 s-shift followup 0）",
		shifted.ok === false && shifted.results[0].reason === "target-changed" && host2.live.get("s-shift").followups.length === 0
			&& (await rt2.core.getTeam(t2.id)).roles.find((r) => r.role === "shift").current === "s-new-owner");

	// R3: delivery checks the target session cwd is an existing directory BEFORE
	// ensureLive/resume; missing/non-directory => refused workspace-unavailable, no wake/no delivery.
	for (const role of ["nogone", "gone-live"]) await rt2.core.addRole(t2.id, role, "c");
	const missingColdDir = path.join(ROOT, "missing-ws-dir-cold");
	const missingLiveDir = path.join(ROOT, "missing-ws-dir-live");
	host2.addRecord("s-nogone");
	host2.observe("s-nogone", {}, { cwd: missingColdDir });
	await rt2.core.setRole(t2.id, "nogone", "s-nogone", "c");
	const goneLive = makeAgent("s-live-gone", "idle");
	goneLive.session.header.cwd = missingLiveDir;
	host2.live.set("s-live-gone", goneLive);
	host2.addRecord("s-live-gone");
	await rt2.core.setRole(t2.id, "gone-live", "s-live-gone", "c");
	const coldGoneResumeBefore = host2.resumeCalls.filter((call) => call.resumeSessionId === "s-nogone").length;
	const goneCold = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "nogone", message: "gone cold" }, sender: "c" });
	const goneLiveRes = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "gone-live", message: "gone live" }, sender: "c" });
	let fileNotDir = null;
	const notDirPath = path.join(ROOT, "not-a-directory-cwd");
	fs.writeFileSync(notDirPath, "file");
	for (const role of ["cold-notdir"]) await rt2.core.addRole(t2.id, role, "c");
	host2.live.set("s-cold-notdir", makeAgent("s-cold-notdir", "idle"));
	host2.live.get("s-cold-notdir").session.header.cwd = notDirPath;
	host2.addRecord("s-cold-notdir");
	await rt2.core.setRole(t2.id, "cold-notdir", "s-cold-notdir", "c");
	fileNotDir = await runSend({ core: rt2.core, delivery: rt2.delivery, args: { team: "coldteam", role: "cold-notdir", message: "file cwd" }, sender: "c" });
	check("v2-delivery-workspace-check: live 目标 cwd 缺失/非目录 → refused workspace-unavailable 不投递；冷目标 cwd 缺失 → 在 agents.resume 前即 refused workspace-unavailable（agents.resume 0 次、不唤醒、不投递）；不写 pending 重复项",
		goneCold.ok === false && goneCold.results.length === 1 && goneCold.results[0].reason === "workspace-unavailable"
			&& host2.resumeCalls.filter((call) => call.resumeSessionId === "s-nogone").length === coldGoneResumeBefore && host2.live.get("s-nogone") === undefined
			&& goneLiveRes.ok === false && goneLiveRes.results[0].reason === "workspace-unavailable" && goneLive.followups.length === 0 && goneLive.steers.length === 0
			&& fileNotDir.ok === false && fileNotDir.results[0].reason === "workspace-unavailable" && host2.live.get("s-cold-notdir").followups.length === 0);

	// fan-out: while the FIRST target is being resumed, the SECOND target is withdrawn.
	// The loop must re-check eligibility before waking the second target => no resume,
	// refused target-changed, and results stay at one entry per target (no pending).
	const host3 = makeHost();
	const rt3 = makeRuntime(host3);
	host3.live.set("c", makeAgent("c", "idle")); host3.addRecord("c");
	for (const id of ["s-first", "s-second", "s-second-mate"]) host3.addRecord(id);
	host3.observe("s-first");
	host3.observe("s-second");
	const t3 = await rt3.core.createTeam({ name: "fan", teamRoot: dir("fan-root") }, "c");
	for (const role of ["first", "second"]) await rt3.core.addRole(t3.id, role, "c");
	await rt3.core.setRole(t3.id, "first", "s-first", "c");
	await rt3.core.setRole(t3.id, "second", "s-second", "c");
	host3.resumeHooks.set("s-first", async () => {
		await rt3.core.setRole(t3.id, "second", "s-second-mate", "c");
	});
	const fanChange = await runSend({ core: rt3.core, delivery: rt3.delivery, args: { team: "fan", roles: ["first", "second"], message: "fan-change" }, sender: "c" });
	check("v2-send-fanout-preresume-recheck: 多选首目标恢复期间后者被撤下 → 后者在 resume 前复核 refused target-changed，不调用 agents.resume、不唤醒不投递；首目标 delivered；结果恰 2 条、无 pending",
		fanChange.ok === true && fanChange.results.length === 2 && fanChange.delivered === 1 && fanChange.refused === 1
			&& fanChange.results[0].role === "first" && fanChange.results[0].status === "delivered" && host3.live.get("s-first").followups.length === 1
			&& fanChange.results[1].role === "second" && fanChange.results[1].status === "refused" && fanChange.results[1].reason === "target-changed"
			&& host3.resumeCalls.filter((call) => call.resumeSessionId === "s-second").length === 0
			&& host3.live.get("s-second") === undefined && host3.live.get("s-second-mate") === undefined
			&& (await rt3.core.getTeam(t3.id)).roles.find((r) => r.role === "second").current === "s-second-mate"
			&& fanChange.results.every((r) => r.status !== "pending"));

	// single target: getTeam throwing store-corrupt must overwrite the reserved
	// resultIndex (one refused entry, not pending + extra refused).
	host3.live.set("s-live", makeAgent("s-live", "idle")); host3.addRecord("s-live");
	await rt3.core.addRole(t3.id, "live", "c");
	await rt3.core.setRole(t3.id, "live", "s-live", "c");
	let flakyGetTeamCalls = 0;
	const flakyCore = { ...rt3.core, getTeam: async (id) => {
		flakyGetTeamCalls += 1;
		if (flakyGetTeamCalls === 1) return rt3.core.getTeam(id); // pre-resume check succeeds
		throw Object.assign(new Error("store corrupt during revalidation"), { code: "store-corrupt" }); // post-resume re-read fails
	} };
	const flaky = await runSend({ core: flakyCore, delivery: rt3.delivery, args: { team: "fan", role: "live", message: "flaky" }, sender: "c" });
	check("v2-send-single-resultindex: 单目标唤醒前复核通过、恢复后重验 getTeam 抛 store-corrupt → 结果恰 1 条 refused store-corrupt（按 resultIndex 覆盖占位，不出现 pending+refused 两条/refused=2）；不投递",
		flaky.ok === false && flaky.results.length === 1 && flaky.delivered === 0 && flaky.refused === 1
			&& flaky.results[0].status === "refused" && flaky.results[0].reason === "store-corrupt" && flaky.results[0].role === "live"
			&& flaky.results.every((r) => r.status !== "pending") && host3.live.get("s-live").followups.length === 0);
}

// ---------------------------------------------------------------------------
// 3) custom topology + team-specific permissions (fresh runtime)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	host.live.set("c", makeAgent("c", "idle")); host.addRecord("c");
	for (const id of ["s-w2", "s-h2", "s-out"]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const t = await rt.core.createTeam({ name: "topo", teamRoot: dir("topo-root"), topology: { mode: "custom", edges: [{ from: "coordinator", to: "worker" }] } }, "c");
	await rt.core.addRole(t.id, "worker", "c");
	await rt.core.addRole(t.id, "helper", "c");
	await rt.core.setRole(t.id, "worker", "s-w2", "c");
	await rt.core.setRole(t.id, "helper", "s-h2", "c");
	const ok = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "worker", message: "edge ok" }, sender: "c" });
	const blocked = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "helper", message: "no edge" }, sender: "c" });
	const reverse = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "coordinator", message: "reverse" }, sender: "s-w2" });
	const multi = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", roles: ["helper", "worker"], message: "partial" }, sender: "c" });
	const broadcast = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "*", message: "broadcast topo" }, sender: "c" });
	const outsider = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "worker", message: "x" }, sender: "s-out" });
	const invalidArgs = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", targetSessionId: "s-w2", message: "x" }, sender: "c" });
	const both = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "topo", role: "worker", roles: ["worker"], message: "x" }, sender: "c" });
	check("v2-send-custom-topology: custom 仅按有向边——coordinator→worker 通、→helper refused not-in-range、worker→coordinator 拒；多选 helper 拒/worker 继续；广播也按拓扑逐目标 refused；非成员 not-member；旧字段/role+roles 同给 invalid-args",
		ok.ok === true && ok.results[0].status === "delivered"
			&& blocked.ok === false && blocked.results[0].reason === "not-in-range" && host.live.get("s-h2").followups.length === 0
			&& reverse.ok === false && reverse.results[0].reason === "not-in-range"
			&& multi.results[0].role === "helper" && multi.results[0].status === "refused" && multi.results[0].reason === "not-in-range" && multi.results[1].role === "worker" && multi.results[1].status === "delivered"
			&& broadcast.ok === true && broadcast.results.find((r) => r.role === "helper")?.reason === "not-in-range" && broadcast.results.find((r) => r.role === "worker")?.status === "delivered"
			&& outsider.ok === false && outsider.error.code === "not-member"
			&& invalidArgs.ok === false && invalidArgs.error.code === "invalid-args"
			&& both.ok === false && both.error.code === "invalid-args");
}

// ---------------------------------------------------------------------------
// 4) phone: new auth-v2 store, default deny, four options, persistence, legacy ignored
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const sender = "s-ps";
	host.live.set(sender, makeAgent(sender, "idle")); host.addRecord(sender);
	const target = "s-pt";
	host.live.set(target, makeAgent(target, "idle")); host.addRecord(target);
	for (const id of ["s-timeout-sender", "s-late-sender", "s-abort-sender"]) { host.live.set(id, makeAgent(id, "idle")); }
	// legacy policy with full auth fields sitting in the SAME home must never be read
	const legacyPolicy = path.join(rt.home, "policy.json");
	fs.mkdirSync(rt.home, { recursive: true });
	fs.writeFileSync(legacyPolicy, JSON.stringify({ policy: { pairs: [{ a: sender, b: target }], trustedSenders: [sender], rememberTargets: [target], receiveMode: "accept" } }));

	// no userQuestions: default deny, target not woken, old policy ignored
	host.services.userQuestions = undefined;
	const noService = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "no dialog" }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-default-deny-legacy-ignored: 无确认服务且 auth-v2 无 grant → refused auth-unavailable（不发送）；旧 policy.json 的 pairs/trustedSenders/receiveMode 不生效；旧文件原样未改",
		noService.ok === false && noService.results[0].reason === "auth-unavailable" && host.live.get(target).followups.length === 0
			&& fs.readFileSync(legacyPolicy, "utf8").includes("receiveMode") && !fs.existsSync(rt.authFile));

	// dialog reject
	const dialogCalls = [];
	host.services.userQuestions = { ask: answerFor("拒绝", dialogCalls) };
	const rejected = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "pls" }, sender, userQuestions: host.services.userQuestions });
	const asked = dialogCalls[0]?.questions?.[0];
	check("v2-phone-dialog-reject: 无 grant 时对 live 目标弹 userQuestions；四选项为 允许/始终允许/配对/拒绝（无屏蔽选项）；选拒绝 → refused auth-denied、零投递、不写任何 grant",
		rejected.ok === false && rejected.results[0].reason === "auth-denied" && host.live.get(target).followups.length === 0
			&& JSON.stringify(asked?.options?.map((o) => o.label)) === JSON.stringify(["允许", "始终允许", "配对", "拒绝"])
			&& !(asked?.options ?? []).some((o) => String(o.label).includes("屏蔽"))
			&& (await rt.authStore.getState()).grants.length === 0);

	// allow once: delivered, not persisted, asks again next time
	const onceCalls = [];
	host.services.userQuestions = { ask: answerFor("允许", onceCalls) };
	const once = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "once" }, sender, userQuestions: host.services.userQuestions });
	const onceAgain = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "once2" }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-allow-once: 选「允许」→ 本次投递成功但不持久化（auth-v2 grants 仍空）；第二次仍弹框（ask 2 次）；parsePhoneAnswer 严格校验 question id 且只接受单一标签，兼容旧标签（接收/总是接收该会话/配对：双向免确认），错 id/多选/空选均 denied",
		once.ok === true && once.results[0].status === "delivered" && once.results[0].auth === "once" && onceCalls.length === 2
			&& onceAgain.ok === true && onceAgain.results[0].auth === "once" && onceCalls.length === 2 && host.live.get(target).followups.length === 2
			&& (await rt.authStore.getState()).grants.length === 0
			&& parsePhoneAnswer({ answers: [{ id: "phone-auth", selected: ["接收"] }] }).kind === "allow"
			&& parsePhoneAnswer({ answers: [{ id: "phone-auth", selected: ["总是接收该会话"] }] }).kind === "always"
			&& parsePhoneAnswer({ answers: [{ id: "phone-auth", selected: ["配对：双向免确认"] }] }).kind === "pair"
			&& parsePhoneAnswer({ answers: [{ id: "other", selected: ["允许"] }] }).kind === "denied"
			&& parsePhoneAnswer({ answers: [{ id: "phone-auth", selected: ["允许", "拒绝"] }] }).kind === "denied"
			&& parsePhoneAnswer({ answers: [{ id: "phone-auth", selected: [] }] }).kind === "denied");

	// always allow: persisted sender grant, next send without userQuestions works, restart keeps it
	const alwaysCalls = [];
	host.services.userQuestions = { ask: answerFor("始终允许", alwaysCalls) };
	const always = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "always-1" }, sender, userQuestions: host.services.userQuestions });
	const authState = await rt.authStore.getState();
	const restartedStore = createAuthV2Store({ dataFile: rt.authFile });
	host.services.userQuestions = undefined;
	const alwaysNext = await runPhone({ authStore: restartedStore, delivery: rt.delivery, args: { sessionId: target, message: "always-2" }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-always-allow-persist: 选「始终允许」→ 写入 auth-v2.json sender grant{sender,recipient}（schema 2）；之后无确认服务也直接投递；新建 authStore 重读（重启）仍免确认；旧 policy.json 未参与",
		always.ok === true && always.results[0].auth === "sender" && authState.schema === 2 && authState.grants.some((g) => g.kind === "sender" && g.sender === sender && g.recipient === target)
			&& alwaysNext.ok === true && alwaysNext.results[0].auth === "sender" && host.live.get(target).followups.length === 4
			&& JSON.parse(fs.readFileSync(rt.authFile, "utf8")).grants.length === 1
			&& isAuthorizedByGrants(authState, sender, target).allowed === true && isAuthorizedByGrants(authState, target, sender).allowed === false);

	// pair: bidirectional, persisted, restart keeps both directions
	const p1 = "s-p1", p2 = "s-p2";
	host.live.set(p1, makeAgent(p1, "idle")); host.addRecord(p1);
	host.live.set(p2, makeAgent(p2, "idle")); host.addRecord(p2);
	const pairCalls = [];
	host.services.userQuestions = { ask: answerFor("配对", pairCalls) };
	const paired = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: p2, message: "pair-1" }, sender: p1, userQuestions: host.services.userQuestions });
	const restarted2 = createAuthV2Store({ dataFile: rt.authFile });
	host.services.userQuestions = undefined;
	const back = await runPhone({ authStore: restarted2, delivery: rt.delivery, args: { sessionId: p1, message: "pair-back" }, sender: p2, userQuestions: host.services.userQuestions });
	const stateAfterPair = await restarted2.getState();
	check("v2-phone-pair: 选「配对」→ auth-v2.json pair grant；双方双向免确认（p1→p2 与 p2→p1 均免询问，重启后仍有效）；一份 pair grant 同时存在且不含旧字段",
		paired.ok === true && paired.results[0].auth === "pair" && back.ok === true && back.results[0].auth === "pair"
			&& stateAfterPair.grants.some((g) => g.kind === "pair" && ((g.a === p1 && g.b === p2) || (g.a === p2 && g.b === p1)))
			&& host.live.get(p2).followups.length === 1 && host.live.get(p1).followups.length === 1
			&& !Object.hasOwn(stateAfterPair, "pairs") && !Object.hasOwn(stateAfterPair, "trustedSenders"));

	// timeout => default deny
	host.services.userQuestions = { ask: (request) => new Promise((_resolve, reject) => {
		const keepAlive = setTimeout(() => reject(new Error("stub dialog never answered")), 1000);
		request.signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(new Error("aborted")); }, { once: true });
	}) };
	const beforeTimeout = host.live.get(target).followups.length;
	const timedOut = await runPhone({ authStore: createAuthV2Store({ dataFile: rt.authFile }), delivery: rt.delivery, args: { sessionId: target, message: "timeout" }, sender: "s-timeout-sender", agent: host.live.get("s-timeout-sender"), timeoutMs: 15, userQuestions: host.services.userQuestions });
	check("v2-phone-timeout-deny: 确认框超时（signal abort）→ refused auth-denied（detail 含超时/默认拒绝），零投递",
		timedOut.ok === false && timedOut.results[0].reason === "auth-denied" && timedOut.results[0].detail.includes("默认拒绝") && host.live.get(target).followups.length === beforeTimeout);

	// self + schema rejections
	const self = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: sender, message: "self" }, sender, userQuestions: host.services.userQuestions });
	const unknownKey = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: target, message: "x", broadcast: true }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-validation: 自投 refused/error self（不弹框不投递）；数组/广播字段/额外字段 → invalid-args；只接受单个 sessionId + message",
		self.ok === false && (self.error?.code === "self" || self.results?.[0]?.reason === "self") && unknownKey.ok === false && unknownKey.error.code === "invalid-args");

	// cold target with dialog: authorization MUST run BEFORE any wake-up; the dialog
	// is bound to the caller's live root agent (request.agent; never the target), and
	// only an authorized answer resumes/delivers.
	const coldTarget = "s-pcold";
	host.addRecord(coldTarget);
	host.observe(coldTarget);
	const coldCalls = [];
	let liveAtDialog = null;
	let resumeAtDialog = null;
	const coldResumeBefore = host.resumeCalls.filter((call) => call.resumeSessionId === coldTarget).length;
	host.services.userQuestions = { ask: async (request) => {
		liveAtDialog = host.live.get(coldTarget) !== undefined;
		resumeAtDialog = host.resumeCalls.filter((call) => call.resumeSessionId === coldTarget).length;
		coldCalls.push(request);
		return { answers: [{ id: request.questions[0].id, selected: ["允许"] }] };
	} };
	const senderLiveAgent = host.live.get(sender);
	const coldPhone = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: coldTarget, message: "cold phone" }, sender, agent: senderLiveAgent, userQuestions: host.services.userQuestions });
	check("v2-phone-authorize-before-wake: 无 grant 冷目标先弹授权对话框，request.agent === 发送方 caller 的 live root agent（不是目标）；询问时目标未 resume 仍未 live，只有允许后才 ensureLive/resume（single-flight）并投递 followup 1",
		coldPhone.ok === true && coldPhone.results[0].status === "delivered" && host.live.get(coldTarget).followups.length === 1
			&& coldCalls[0]?.agent === senderLiveAgent && coldCalls[0]?.agent !== undefined && coldCalls[0]?.agent !== host.live.get(coldTarget) && liveAtDialog === false && resumeAtDialog === 0
			&& host.resumeCalls.filter((call) => call.resumeSessionId === coldTarget).length === coldResumeBefore + 1);
	// cold + reject => no resume, no delivery
	const coldReject = "s-pcold-rej";
	host.addRecord(coldReject);
	host.observe(coldReject);
	host.services.userQuestions = { ask: answerFor("拒绝", []) };
	const rejBefore = host.resumeCalls.filter((call) => call.resumeSessionId === coldReject).length;
	const coldRejected = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: coldReject, message: "cold reject" }, sender, agent: host.live.get(sender), userQuestions: host.services.userQuestions });
	check("v2-phone-cold-reject-no-wake: 无 grant 冷目标 + 用户拒绝 → auth-denied，未调用 agents.resume、未唤醒/未投递",
		coldRejected.ok === false && coldRejected.results[0].reason === "auth-denied"
			&& host.resumeCalls.filter((call) => call.resumeSessionId === coldReject).length === rejBefore && host.live.get(coldReject) === undefined);
	// cold + timeout with a stub that ignores abort and resolves late with 允许 => denied, no resume
	const coldLate = "s-pcold-late";
	host.addRecord(coldLate);
	host.observe(coldLate);
	let coldLateResolved = false;
	host.services.userQuestions = { ask: (request) => new Promise((resolve) => {
		setTimeout(() => { coldLateResolved = true; resolve({ answers: [{ id: request.questions[0].id, selected: ["允许"] }] }); }, 30);
	}) };
	const lateBefore = host.resumeCalls.filter((call) => call.resumeSessionId === coldLate).length;
	const coldLateResult = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: coldLate, message: "cold late allow" }, sender, agent: host.live.get(sender), timeoutMs: 8, userQuestions: host.services.userQuestions });
	await new Promise((resolve) => setTimeout(resolve, 45));
	check("v2-phone-cold-timeout-late: 冷目标授权超时（8ms），stub 忽略 abort 并在 30ms 后返回「允许」→ 独立超时仍 auth-denied（迟到答案已忽略）；不调用 agents.resume、不唤醒、不投递",
		coldLateResult.ok === false && coldLateResult.results[0].reason === "auth-denied" && coldLateResult.results[0].detail.includes("迟到") && coldLateResolved === true
			&& host.resumeCalls.filter((call) => call.resumeSessionId === coldLate).length === lateBefore && host.live.get(coldLate) === undefined);
	// live target + late allow after timeout => ignored, no delivery
	const lateTarget = "s-pt-late";
	host.live.set(lateTarget, makeAgent(lateTarget, "idle"));
	host.addRecord(lateTarget);
	let lateResolved = false;
	host.services.userQuestions = { ask: (request) => new Promise((resolve) => {
		setTimeout(() => { lateResolved = true; resolve({ answers: [{ id: request.questions[0].id, selected: ["允许"] }] }); }, 30);
	}) };
	const lateAllowed = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: lateTarget, message: "late live allow" }, sender: "s-late-sender", agent: host.live.get("s-late-sender"), timeoutMs: 8, userQuestions: host.services.userQuestions });
	await new Promise((resolve) => setTimeout(resolve, 45));
	check("v2-phone-late-answer-ignored: live 目标确认超时 8ms，stub 忽略 abort 且 30ms 后返回「允许」→ auth-denied（detail 含迟到/默认拒绝），零投递、不写该发送方 grant",
		lateAllowed.ok === false && lateAllowed.results[0].reason === "auth-denied" && lateAllowed.results[0].detail.includes("迟到") && lateResolved === true
			&& host.live.get(lateTarget).followups.length === 0
			&& isAuthorizedByGrants(await rt.authStore.getState(), "s-late-sender", lateTarget).allowed === false);
	// exec.signal aborted while dialog ignores abort and answers allow late => denied
	const abortTarget = "s-pt-abort";
	host.live.set(abortTarget, makeAgent(abortTarget, "idle"));
	host.addRecord(abortTarget);
	const abortController = new AbortController();
	host.services.userQuestions = { ask: (request) => new Promise((resolve) => {
		setTimeout(() => resolve({ answers: [{ id: request.questions[0].id, selected: ["允许"] }] }), 30);
	}) };
	const abortTimer = setTimeout(() => abortController.abort(), 5);
	const abortedResult = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: abortTarget, message: "abort signal" }, sender: "s-abort-sender", agent: host.live.get("s-abort-sender"), timeoutMs: 1000, signal: abortController.signal, userQuestions: host.services.userQuestions });
	clearTimeout(abortTimer);
	await new Promise((resolve) => setTimeout(resolve, 45));
	check("v2-phone-signal-abort-ignores-late: exec.signal 5ms abort，stub 忽略 abort 并 30ms 后返回「允许」→ auth-denied（已取消/默认拒绝），迟到答案不投递",
		abortedResult.ok === false && abortedResult.results[0].reason === "auth-denied" && host.live.get(abortTarget).followups.length === 0);
	// no confirm service: cold target must NOT be woken
	const coldNoService = "s-pcold2";
	host.addRecord(coldNoService);
	host.observe(coldNoService);
	host.services.userQuestions = undefined;
	const resumeBefore = host.resumeCalls.length;
	const deniedCold = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: coldNoService, message: "no wake" }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-no-service-no-wake: 无确认服务且无 grant 的冷目标 → auth-unavailable 拒绝，且未调用 agents.resume（不空唤醒）",
		deniedCold.ok === false && deniedCold.results[0].reason === "auth-unavailable" && host.resumeCalls.length === resumeBefore && host.live.get(coldNoService) === undefined);
	// corrupt auth file fails closed before any dialog/wake
	const corruptFile = path.join(dir("corrupt-auth"), "auth-v2.json");
	fs.writeFileSync(corruptFile, "{bad json");
	const corruptStore = {
		async checkAuthorization() { throw Object.assign(new Error("bad auth"), { code: "auth-v2-corrupt" }); },
		async addSenderGrant() { throw new Error("unused"); },
		async addPair() { throw new Error("unused"); },
	};
	host.services.userQuestions = undefined;
	const corruptRes = await runPhone({ authStore: corruptStore, delivery: rt.delivery, args: { sessionId: target, message: "x" }, sender, userQuestions: host.services.userQuestions });
	check("v2-phone-auth-corrupt-fail-closed: auth-v2 损坏/读取失败 → 顶层 auth-v2-corrupt，不弹框、不唤醒、不发送",
		corruptRes.ok === false && corruptRes.error.code === "auth-v2-corrupt" && corruptRes.results.length === 0 && fs.readFileSync(corruptFile, "utf8") === "{bad json");
}

// ---------------------------------------------------------------------------
// 5) roster: get (member visibility/history) + sessions (coordinator-only, root filter, query, paging, title, activity)
// ---------------------------------------------------------------------------
{
	const records = [];
	const titles = new Map();
	for (let i = 1; i <= 22; i += 1) {
		const id = `session-r-${String(i).padStart(4, "0")}`;
		records.push({ header: { id, createdAt: 1_800_000_000_000 + i, cwd: "D:\\w", agentPreset: "standard", origin: null, parentSession: null, delegationDepth: 0 }, live: i === 1, persisted: true });
		titles.set(id, { title: i === 7 ? "Root unique alpha-only title" : `Root title ${i}`, updatedAt: 1_800_000_000_000 + i * 10 });
	}
	records.push({ header: { id: "session-sub-0001", createdAt: 1_800_000_000_100, cwd: "D:\\w", agentPreset: "standard", origin: "subagent", parentSession: "session-r-0001", delegationDepth: 1 }, live: false, persisted: true });
	titles.set("session-sub-0001", { title: "Root should not include subagent", updatedAt: 1_800_000_000_100 });
	const host = makeHost({ records: undefined, titles });
	host.services.sessionQuery = undefined;
	const rt = makeRuntime(host);
	// roster uses runtime.sessionQuery (host.sessionQuery) which reads host.records; set custom listSessions/titles
	host.records.length = 0;
	for (const rec of records) host.records.push(rec);
	host.sessionQuery.listSessions = async () => records;
	host.sessionQuery.readTitle = async (id) => { const v = titles.get(id); if (v instanceof Error) throw v; return v ?? null; };
	host.observe("session-r-0001", { sessionListMetadata: { lastPromptAt: 1_800_000_009_999 } });
	host.observe("session-r-0002", { title: { updatedAt: 1_800_000_002_345 } });
	const c = "s-caller";
	host.live.set(c, makeAgent(c, "idle")); host.addRecord(c);
	host.live.set("s-a", makeAgent("s-a", "idle")); host.addRecord("s-a");
	const alpha = await rt.core.createTeam({ name: "alpha", teamRoot: dir("alpha-root") }, c);
	await rt.core.addRole(alpha.id, "worker", c);
	await rt.core.addRole(alpha.id, "vacant-role", c);
	await rt.core.setRole(alpha.id, "worker", "s-a", c);
	const beta = await rt.core.createTeam({ name: "beta", teamRoot: dir("beta-root") }, "s-other");
	await rt.core.addRole(beta.id, "worker", "s-other");
	host.live.set("s-b", makeAgent("s-b", "idle"));
	await rt.core.setRole(beta.id, "worker", "s-b", "s-other");

	const getMember = await runRosterGet({ core: rt.core, args: { action: "get" }, caller: "s-a" });
	const getTeam = await runRosterGet({ core: rt.core, args: { action: "get", team: "alpha" }, caller: "s-a" });
	const getOtherDenied = await runRosterGet({ core: rt.core, args: { action: "get", team: "beta" }, caller: "s-a" });
	const textMember = formatRosterGet(getMember);
	check("v2-roster-get: 成员 s-a 省略 team 只看自己现任的 alpha（含角色/现任/vacant/任期史）；指定自己队 alpha 可见；指定别队 beta scope-denied；team 不存在 team-not-found；文本含当前与 vacant",
		getMember.ok === true && getMember.data.teams.length === 1 && getMember.data.teams[0].name === "alpha"
			&& getTeam.ok === true && getTeam.data.teams[0].name === "alpha"
			&& getOtherDenied.ok === false && getOtherDenied.error.code === "scope-denied"
			&& (await runRosterGet({ core: rt.core, args: { action: "get", team: "ghost" }, caller: "s-a" })).error?.code === "team-not-found"
			&& textMember.includes("worker") && textMember.includes("现任 s-a") && textMember.includes("vacant（空缺）") && textMember.includes("任期史"));

	const sessionsDenied = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions" }, caller: "s-a" });
	const sessionsAll = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions" }, caller: c });
	const first = sessionsAll.data.items[0];
	const item1 = first.id === "session-r-0001" ? first : sessionsAll.data.items.find((i) => i.id === "session-r-0001");
	const item2 = sessionsAll.data.items.find((i) => i.id === "session-r-0002");
	check("v2-roster-sessions-roots: 普通成员 s-a 查 sessions → coordinator-only；coordinator s-caller 可查；listSessions 返回 22 根+1 subagent → 只列 22 根（排除 origin='subagent' 且 delegationDepth>0）；标题来自 readTitle snackbar；活/冷来自 record.live；最近活动优先 observation.sessionListMetadata.lastPromptAt（r-0001=…9999），否则 title.updatedAt（r-0002=…2345）",
		sessionsDenied.ok === false && sessionsDenied.error.code === "coordinator-only"
			&& sessionsAll.ok === true && sessionsAll.data.roots === 22 && sessionsAll.data.total === 22 && sessionsAll.data.items.length === 20 && sessionsAll.data.nextCursor === 20
			&& sessionsAll.data.items.every((i) => i.id !== "session-sub-0001") && first.id === "session-r-0001" && first.live === true && first.title === "Root title 1"
			&& item1?.recentActivity === 1_800_000_009_999 && item2?.recentActivity === 1_800_000_002_345
			&& (await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", cursor: 20 }, caller: c })).data.items.length === 2);

	const secondPage = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", limit: 3, cursor: 3 }, caller: c });
	const page1 = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", limit: 3, cursor: 0 }, caller: c });
	const firstIds = new Set(page1.data.items.map((i) => i.id));
	const overlap = secondPage.data.items.some((i) => firstIds.has(i.id));
	const queryTitle = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", query: "ALPHA-ONLY" }, caller: c });
	const queryId = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", query: "r-0003" }, caller: c });
	const lastPage = await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", limit: 3, cursor: 21 }, caller: c });
	const textPage = formatRosterSessions(page1);
	check("v2-roster-sessions-query-paging: query 按标题/ID 关键字包含匹配（大小写不敏感：ALPHA-ONLY→r-0007；r-0003→r-0003）；limit/cursor 分页不重叠、越界返回空、最后一页 nextCursor=null；文本含活/冷、id、标题、最近活动、下一页 cursor；非法 limit/cursor invalid-args",
		page1.ok === true && page1.data.items.length === 3 && page1.data.items.map((i) => i.id).join(",") === "session-r-0001,session-r-0002,session-r-0003"
			&& secondPage.ok === true && secondPage.data.items.map((i) => i.id).join(",") === "session-r-0004,session-r-0005,session-r-0006" && overlap === false
			&& queryTitle.ok === true && queryTitle.data.total === 1 && queryTitle.data.items[0].id === "session-r-0007"
			&& queryId.ok === true && queryId.data.total === 1 && queryId.data.items[0].id === "session-r-0003"
			&& lastPage.ok === true && lastPage.data.items.length === 1 && lastPage.data.nextCursor === null
			&& textPage.includes("活") && textPage.includes("冷") && textPage.includes("session-r-0001") && textPage.includes("Root title 1") && textPage.includes("nextCursor") === false && textPage.includes("下一页 cursor=3")
			&& (await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", limit: 0 }, caller: c })).error?.code === "invalid-args"
			&& (await runRosterSessions({ core: rt.core, sessionQuery: host.sessionQuery, args: { action: "sessions", cursor: -1 }, caller: c })).error?.code === "invalid-args");
}

// ---------------------------------------------------------------------------
// 6) team tool: create/delete confirm/add-role/remove-role/set-role/clear-role,
//    coordinator protection, cross-team permission
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-caller";
	host.live.set(caller, makeAgent(caller, "idle")); host.addRecord(caller);
	const callerAgent = host.live.get(caller);
	for (const id of ["s-a", "s-b", "s-c", "s-other", "s-other-2"]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }

	const create = await runTeamAction({ core: rt.core, args: { action: "create", team: "teamx", teamRoot: dir("teamx-root") }, caller, agent: callerAgent, ...teamForm("teamx", dir("teamx-root")) });
	const create2 = await runTeamAction({ core: rt.core, args: { action: "create", name: "teamy", teamRoot: dir("teamy-root") }, caller, agent: callerAgent, ...teamForm("teamy", dir("teamy-root")) });
	const createInstr = await runTeamAction({ core: rt.core, args: { action: "create", team: "bad-instr", teamRoot: dir("bad-instr-root"), instructions: "hack" }, caller });
	const createDup = await runTeamAction({ core: rt.core, args: { action: "create", team: "teamx", teamRoot: dir("dup-root") }, caller, agent: callerAgent, ...teamForm("teamx", dir("dup-root")) });
	check("v2-team-create: action=create（team 或 name 均可）创建成功且创建者自动为 coordinator、instructions 恒空；传 instructions → instructions-human-only 零写入；重复队名 team-name-conflict；teams-v2.json 真实落盘且无 policy.json",
		create.ok === true && create.action === "create" && create.team.name === "teamx" && create.team.roles.find((r) => r.role === "coordinator").current === caller
			&& create.team.instructions === "" && create2.ok === true && create2.team.name === "teamy"
			&& createInstr.ok === false && createInstr.error.code === "instructions-human-only"
			&& createDup.ok === false && createDup.error.code === "team-name-conflict"
			&& fs.existsSync(rt.dataFile) && JSON.parse(fs.readFileSync(rt.dataFile, "utf8")).teams.length === 2
			&& !fs.existsSync(path.join(rt.home, "policy.json")));

	// second team for cross-team permission checks
	const otherTeam = await runTeamAction({ core: rt.core, args: { action: "create", team: "other", teamRoot: dir("other-root") }, caller: "s-other", agent: host.live.get("s-other"), ...teamForm("other", dir("other-root")) });
	const crossAdd = await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "worker" }, caller: "s-other" });
	const ordinaryAdd = await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "x" }, caller: "s-a" });
	const crossDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "teamx" }, caller: "s-other", userQuestions: host.services.userQuestions });
	check("v2-team-permission: 他队 coordinator s-other / 普通非成员 s-a 对 teamx 的写操作均 not-coordinator（按队隔离）；无确认服务时 delete 也因 coordinator 校验/确认失败不删",
		otherTeam.ok === true && crossAdd.ok === false && crossAdd.error.code === "not-coordinator"
			&& ordinaryAdd.ok === false && ordinaryAdd.error.code === "not-coordinator"
			&& crossDelete.ok === false && crossDelete.error.code === "not-coordinator");

	const add = await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "worker" }, caller });
	const addDup = await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "worker" }, caller });
	const addCoord = await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "coordinator" }, caller });
	const setOk = await runTeamAction({ core: rt.core, args: { action: "set-role", team: "teamx", role: "worker", sessionId: "s-a" }, caller });
	const removeOccupied = await runTeamAction({ core: rt.core, args: { action: "remove-role", team: "teamx", role: "worker" }, caller });
	const setMissing = await runTeamAction({ core: rt.core, args: { action: "set-role", team: "teamx", role: "worker", sessionId: "s-ghost" }, caller });
	const setCoord = await runTeamAction({ core: rt.core, args: { action: "set-role", team: "teamx", role: "coordinator", sessionId: "s-a" }, caller });
	const clearOk = await runTeamAction({ core: rt.core, args: { action: "clear-role", team: "teamx", role: "worker" }, caller });
	const clearCoord = await runTeamAction({ core: rt.core, args: { action: "clear-role", team: "teamx", role: "coordinator" }, caller });
	const removeOk = await runTeamAction({ core: rt.core, args: { action: "remove-role", team: "teamx", role: "worker" }, caller });
	check("v2-team-role-actions: add-role（重复 role-exists、coordinator reserved-role/保护）→ 占用时 remove-role role-occupied → set-role（session 不存在 session-not-found；禁 coordinator coordinator-protected）→ clear-role 成功、clear coordinator coordinator-protected → 空席后 remove-role 成功全部走 core",
		add.ok === true && add.team.roles.some((r) => r.role === "worker" && r.current === null) && addDup.error?.code === "role-exists" && addCoord.error?.code === "reserved-role"
			&& removeOccupied.error?.code === "role-occupied" && setOk.ok === true && setOk.team.roles.find((r) => r.role === "worker").current === "s-a"
			&& setMissing.error?.code === "session-not-found" && setCoord.error?.code === "coordinator-protected"
			&& clearOk.ok === true && clearOk.team.roles.find((r) => r.role === "worker").current === null && clearCoord.error?.code === "coordinator-protected"
			&& removeOk.ok === true && removeOk.team.roles.some((r) => r.role === "worker") === false);

	// cross-seat conflicts through set-role
	await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "seat-a" }, caller });
	await runTeamAction({ core: rt.core, args: { action: "add-role", team: "teamx", role: "seat-b" }, caller });
	await runTeamAction({ core: rt.core, args: { action: "add-role", team: "other", role: "worker" }, caller: "s-other" });
	const seatCoordConflict = await runTeamAction({ core: rt.core, args: { action: "set-role", team: "teamx", role: "seat-a", sessionId: "s-other" }, caller });
	await runTeamAction({ core: rt.core, args: { action: "set-role", team: "other", role: "worker", sessionId: "s-b" }, caller: "s-other" });
	const seatOrdConflict = await runTeamAction({ core: rt.core, args: { action: "set-role", team: "teamx", role: "seat-a", sessionId: "s-b" }, caller });
	check("v2-team-seat-conflicts: set-role 目标 session 为别队 coordinator → coordinator-seat-conflict；为别队普通成员 → ordinary-seat-conflict（跨队席位不变量）", seatCoordConflict.error?.code === "coordinator-seat-conflict" && seatOrdConflict.error?.code === "ordinary-seat-conflict");

	// delete confirm: no service / cancel / confirm label / confirm-period change
	host.services.userQuestions = undefined;
	const noService = await runTeamAction({ core: rt.core, args: { action: "delete", team: "teamx" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const afterNoService = await rt.core.getTeam(create.team.id);
	const dialogCalls = [];
	host.services.userQuestions = { ask: answerFor("取消", dialogCalls) };
	const cancelled = await runTeamAction({ core: rt.core, args: { action: "delete", team: "teamx" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const dialog = dialogCalls[0]?.questions?.[0];
	check("v2-team-delete-confirm-deny: 无 userQuestions → confirmation-denied 团队保留；弹框选「取消」→ confirmation-denied 团队保留；确认框含 action/teamName/teamRoot/detail 且选项为 确认删除/取消；teamRoot 文件不删",
		noService.ok === false && noService.error.code === "confirmation-denied" && afterNoService !== null
			&& cancelled.ok === false && cancelled.error.code === "confirmation-denied" && (await rt.core.getTeam(create.team.id)) !== null
			&& JSON.stringify(dialog?.options?.map((o) => o.label)) === JSON.stringify(["确认删除", "取消"])
			&& dialog?.detail?.includes("teamRoot") && dialog?.question?.includes("teamx") && dialogCalls[0]?.agent === callerAgent);

	// delete confirmed — marker file in teamRoot must survive
	const marker = path.join(create.team.teamRoot, "keep-me.md");
	fs.writeFileSync(marker, "legacy teamRoot file");
	host.services.userQuestions = { ask: answerFor("确认删除", []) };
	const deleted = await runTeamAction({ core: rt.core, args: { action: "delete", team: "teamx" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	check("v2-team-delete-confirmed: 确认框选「确认删除」→ 仅删 teams-v2 注册（getTeam null），teamRoot 文件保留不删；同名可重建新 id",
		deleted.ok === true && deleted.action === "delete" && (await rt.core.getTeam(create.team.id)) === null && fs.readFileSync(marker, "utf8") === "legacy teamRoot file");

	// confirm-period change: add role in ask callback → team-changed with reason, team kept
	const t3 = await runTeamAction({ core: rt.core, args: { action: "create", team: "race", teamRoot: dir("race-root") }, caller, agent: callerAgent, ...teamForm("race", dir("race-root")) });
	let raceCalls = 0;
	host.services.userQuestions = { ask: async () => { raceCalls += 1; await rt.core.addRole(t3.team.id, "new-role", caller); return { answers: [{ id: "team-agency-v2-team-delete", selected: ["确认删除"] }] }; } };
	const raceDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "race" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const raceTeam = await rt.core.getTeam(t3.team.id);
	check("v2-team-delete-stale: 确认期间加角色 → 拒绝删除 team-changed，消息写明原因（新增角色：new-role），团队保留且新角色仍在（不完成删除）",
		raceDelete.ok === false && raceDelete.error.code === "team-changed" && raceDelete.error.message.includes("新增角色") && raceDelete.error.message.includes("new-role")
			&& raceTeam !== null && raceTeam.roles.some((r) => r.role === "new-role"));

	// strict answer validation (exact question id + exactly one selected label)
	const strictTeam = await runTeamAction({ core: rt.core, args: { action: "create", team: "del-strict", teamRoot: dir("del-strict-root") }, caller, agent: callerAgent, ...teamForm("del-strict", dir("del-strict-root")) });
	const strictId = strictTeam.team.id;
	host.services.userQuestions = { ask: async () => ({ answers: [{ id: "other-question", selected: ["确认删除"] }] }) };
	const wrongId = await runTeamAction({ core: rt.core, args: { action: "delete", team: "del-strict" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	host.services.userQuestions = { ask: async () => ({ answers: [{ id: "team-agency-v2-team-delete", selected: ["取消", "确认删除"] }] }) };
	const multiSelect = await runTeamAction({ core: rt.core, args: { action: "delete", team: "del-strict" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	check("v2-team-delete-answer-strict: 收到不相关 question id 的「确认删除」或 selected=[\"取消\",\"确认删除\"] 多选答卷 → 均 confirmation-denied 且零删除（团队保留）",
		wrongId.ok === false && wrongId.error.code === "confirmation-denied" && multiSelect.ok === false && multiSelect.error.code === "confirmation-denied" && (await rt.core.getTeam(strictId)) !== null);

	// late confirm after independent timeout (stub ignores abort, resolves confirm at 30ms)
	let lateDeleteResolved = false;
	host.services.userQuestions = { ask: (request) => new Promise((resolve) => {
		setTimeout(() => { lateDeleteResolved = true; resolve({ answers: [{ id: request.questions[0].id, selected: ["确认删除"] }] }); }, 30);
	}) };
	const lateDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "del-strict" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions, timeoutMs: 8 });
	await new Promise((resolve) => setTimeout(resolve, 45));
	// exec.signal aborted while dialog ignores abort and answers confirm at 30ms
	const delAbort = new AbortController();
	host.services.userQuestions = { ask: (request) => new Promise((resolve) => {
		setTimeout(() => resolve({ answers: [{ id: request.questions[0].id, selected: ["确认删除"] }] }), 30);
	}) };
	const delAbortTimer = setTimeout(() => delAbort.abort(), 5);
	const abortedDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "del-strict" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions, signal: delAbort.signal, timeoutMs: 1000 });
	clearTimeout(delAbortTimer);
	await new Promise((resolve) => setTimeout(resolve, 45));
	check("v2-team-delete-late-answer-ignored: 确认超时 8ms 后 30ms 迟到「确认删除」或 exec.signal 5ms abort 后迟到「确认删除」→ 均 confirmation-denied、零删除（团队仍存在、迟到答案被忽略）",
		lateDelete.ok === false && lateDelete.error.code === "confirmation-denied" && lateDeleteResolved === true
			&& abortedDelete.ok === false && abortedDelete.error.code === "confirmation-denied" && (await rt.core.getTeam(strictId)) !== null);
}

// ---------------------------------------------------------------------------
// 7) summon: host-only session creation, title/workspace, optional binding,
//    zero lifecycle writes, created-unbound keeps the session
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-caller";
	host.live.set(caller, makeAgent(caller, "idle")); host.addRecord(caller);
	const wsDir = dir("ws-main");
	host.addWorkspace("ws-1", wsDir);
	const team = await rt.core.createTeam({ name: "sum", teamRoot: dir("sum-root") }, caller);
	await rt.core.addRole(team.id, "worker", caller);
	await rt.core.addRole(team.id, "taken", caller);
	host.live.set("s-taken", makeAgent("s-taken", "idle")); host.addRecord("s-taken");
	await rt.core.setRole(team.id, "taken", "s-taken", caller);
	host.live.set("s-member", makeAgent("s-member", "idle")); host.addRecord("s-member");
	await rt.core.addRole(team.id, "member", caller); // placeholder; s-member won't be bound here

	const beforeFiles = fs.readdirSync(rt.home).sort();
	const plain = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Plain Session", workspaceId: "ws-1" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const createOpt = host.createCalls[0];
	check("v2-summon-plain: 无 team 的新建普通会话：agents.create 收到 meta.cwd=workspaceRegistry 解析的主目录、meta.agentPreset、agentOptions=宿主默认模型；id 返回；sessionTitle.rename(name)；workspace.attachSession；不写 lifecycle/resident/grant（仅 teams-v2.json 存在，无 lifecycle.json/policy.json）",
		plain.ok === true && plain.created === true && plain.bound === false && typeof plain.sessionId === "string"
			&& createOpt?.meta?.cwd === wsDir && createOpt?.meta?.agentPreset === "standard"
			&& createOpt?.agentOptions?.provider === "prov-default" && createOpt?.agentOptions?.model === "model-default"
			&& host.renamed.some((r) => r.title === "Plain Session" && r.sessionId === plain.sessionId)
			&& host.attached.some((a) => a.sessionId === plain.sessionId && a.workspaceId === "ws-1")
			&& host.mounted.includes("standard")
			&& !fs.existsSync(path.join(rt.home, "lifecycle.json")) && !fs.existsSync(path.join(rt.home, "policy.json"))
			&& !fs.existsSync(rt.authFile)
			&& !fs.existsSync(path.join(rt.home, "residents.json")));

	const explicit = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Explicit Model", workspaceId: "ws-1", provider: "prov-x", model: "model-y" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const explicitOpt = host.createCalls.at(-1);
	check("v2-summon-explicit-model: provider+model 显式给出时原样传给 agents.create（不用宿主默认）", explicit.ok === true && explicitOpt.agentOptions.provider === "prov-x" && explicitOpt.agentOptions.model === "model-y");

	const bound = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Bound Session", workspaceId: "ws-1", preset: "standard", team: "sum", role: "worker" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const boundTeam = await rt.core.getTeam(team.id);
	check("v2-summon-team-bind: team+role（coordinator 调用、role 存在且 vacant）→ 新建宿主会话后 core.setRole 绑定成功；返回 bound:true 与 team/role；不写 lifecycle/resident",
		bound.ok === true && bound.bound === true && bound.team === "sum" && bound.role === "worker" && bound.sessionId === boundTeam.roles.find((r) => r.role === "worker").current
			&& !fs.existsSync(path.join(rt.home, "lifecycle.json")));

	// pre-validation failures: zero create
	const createBefore = host.createCalls.length;
	const notCoord = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope", workspaceId: "ws-1", team: "sum", role: "member" }, caller: "s-taken",
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const occupied = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope2", workspaceId: "ws-1", team: "sum", role: "taken" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const noRole = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope3", workspaceId: "ws-1", team: "sum", role: "ghost" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const coordRole = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope4", workspaceId: "ws-1", team: "sum", role: "coordinator" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const badWs = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope5", workspaceId: "ws-ghost" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const noModel = await runSummonV2({
		core: rt.core, args: { action: "create", name: "Nope6", workspaceId: "ws-1" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: null,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	check("v2-summon-prevalidation-zero-create: 非 coordinator not-coordinator；role 已占 role-occupied；role 不存在 role-not-found；coordinator 角色 coordinator-protected；未知 workspaceId workspace-not-found；缺默认模型且未给 provider+model model-required；以上均不在宿主建会话（agents.create 次数不增）",
		notCoord.error?.code === "not-coordinator" && occupied.error?.code === "role-occupied" && noRole.error?.code === "role-not-found"
			&& coordRole.error?.code === "coordinator-protected" && badWs.error?.code === "workspace-not-found" && noModel.error?.code === "model-required"
			&& host.createCalls.length === createBefore);

	// bind failure after creation: no delete, report created-unbound
	const realCore = rt.core;
	const racingCore = {
		listTeams: (...a) => realCore.listTeams(...a),
		getTeam: (...a) => realCore.getTeam(...a),
		setRole: async () => { throw Object.assign(new Error("role became occupied during creation"), { code: "role-occupied" }); },
	};
	const unbound = await runSummonV2({
		core: racingCore, args: { action: "create", name: "Race Session", workspaceId: "ws-1", team: "sum", role: "member" }, caller,
		agents: host.agents, agentPresets: host.services.agentPresets, defaultModel: host.services.agentDefaultModel,
		workspaceRegistry: host.services.workspaceRegistry, sessionTitle: host.services.sessionTitle,
	});
	const unboundLive = host.live.get(unbound.sessionId);
	const afterUnboundTeam = await rt.core.getTeam(team.id);
	check("v2-summon-created-unbound: 预检通过但建会话后 setRole 失败 → 返回 ok:false / error.created-unbound（cause=role-occupied 含原因与 sessionId），已建会话保留在宿主且未被删除，团队角色仍 vacant",
		unbound.ok === false && unbound.created === true && unbound.bound === false && unbound.error.code === "created-unbound" && unbound.error.cause === "role-occupied"
			&& typeof unbound.sessionId === "string" && unboundLive !== undefined && unboundLive.id === unbound.sessionId
			&& afterUnboundTeam.roles.find((r) => r.role === "member").current === null
			&& unbound.error.message.includes(unbound.sessionId) && unbound.error.message.includes("保留未删除"));

	// two real runSummonV2 concurrently targeting the same vacant team/role, with a
	// creation barrier so both pass the pre-check before either binds.
	const hostB = makeHost();
	const rtB = makeRuntime(hostB);
	const cB = "s-race-caller";
	hostB.live.set(cB, makeAgent(cB, "idle")); hostB.addRecord(cB);
	hostB.addWorkspace("ws-race", dir("ws-race"));
	const raceTeam = await rtB.core.createTeam({ name: "race-summon", teamRoot: dir("race-summon-root") }, cB);
	await rtB.core.addRole(raceTeam.id, "seat", cB);
	let arrived = 0;
	let releaseBarrier;
	const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
	hostB.createHooks.push(async () => { arrived += 1; if (arrived === 2) releaseBarrier(); await barrier; });
	const raceCommon = { core: rtB.core, caller: cB, agents: hostB.agents, agentPresets: hostB.services.agentPresets, defaultModel: hostB.services.agentDefaultModel, workspaceRegistry: hostB.services.workspaceRegistry, sessionTitle: hostB.services.sessionTitle };
	const [raceA, raceB] = await Promise.all([
		runSummonV2({ ...raceCommon, args: { action: "create", name: "Racer A", workspaceId: "ws-race", team: "race-summon", role: "seat" } }),
		runSummonV2({ ...raceCommon, args: { action: "create", name: "Racer B", workspaceId: "ws-race", team: "race-summon", role: "seat" } }),
	]);
	const raceAfter = await rtB.core.getTeam(raceTeam.id);
	const winners = [raceA, raceB].filter((r) => r.ok === true && r.bound === true);
	const losers = [raceA, raceB].filter((r) => r.ok === false && r.error?.code === "created-unbound");
	check("v2-summon-concurrent-vacant: 两个真实 runSummonV2 并发同 team/role（agents.create 屏障保证同时通过 vacant 预检）→ 锁内 claimVacantRole 条件绑定：恰一个 ok:true bound:true，另一个 created-unbound(cause=role-occupied) 且已建会话保留不删；最终现任=胜者 sessionId，不被覆盖",
		winners.length === 1 && losers.length === 1 && losers[0].error.cause === "role-occupied" && losers[0].created === true && typeof losers[0].sessionId === "string"
			&& hostB.live.has(losers[0].sessionId) && raceAfter.roles.find((r) => r.role === "seat").current === winners[0].sessionId && hostB.createCalls.length === 2);
}

// ---------------------------------------------------------------------------
// 8) status: minimal card, live/cold, placeholders, compact paging, help
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-caller";
	host.live.set(caller, makeAgent(caller, "idle")); host.addRecord(caller);
	host.live.set("s-a", makeAgent("s-a", "idle")); host.addRecord("s-a");
	host.addRecord("s-b"); // cold (not live)
	const alpha = await rt.core.createTeam({ name: "alpha", teamRoot: dir("alpha-root") }, caller);
	for (const role of ["worker", "helper", "vacant-role"]) await rt.core.addRole(alpha.id, role, caller);
	await rt.core.setRole(alpha.id, "worker", "s-a", caller);
	await rt.core.setRole(alpha.id, "helper", "s-b", caller);

	const full = await runStatus({ core: rt.core, args: {}, caller, agents: host.agents });
	const text = formatStatusResult(full);
	const beta = await rt.core.createTeam({ name: "beta", teamRoot: dir("beta-root") }, "s-other");
	const specified = await runStatus({ core: rt.core, args: { team: "beta" }, caller: "s-a", agents: host.agents });
	const nobody = await runStatus({ core: rt.core, args: {}, caller: "s-nobody", agents: host.agents });
	const missing = await runStatus({ core: rt.core, args: { team: "ghost" }, caller, agents: host.agents });
	const alphaCard = full.teams.find((t) => t.name === "alpha");
	const worker = alphaCard.roles.find((r) => r.role === "worker");
	const helper = alphaCard.roles.find((r) => r.role === "helper");
	const vacant = alphaCard.roles.find((r) => r.role === "vacant-role");
	check("v2-status-card: 我所在 team 的角色/现任/vacant 与活/冷（worker s-a 活、helper s-b 冷、vacant-role vacant）；任务看门狗读数已接入（3a）、compact 团队上下文水位标注 compact 模式（3b）、显示禁言中的角色（无）；不含旧 pending/forensics/形态/alerting；指定 team 可读；不存在 team-not-found；非成员为空提示",
		full.ok === true && full.kind === "full" && alphaCard !== undefined && worker?.current === "s-a" && worker?.live === true && helper?.current === "s-b" && helper?.live === false && vacant?.vacant === true
			&& text.includes("任务看门狗：已接入（周期 10 分钟") && text.includes("上下文水位：compact 模式（不监控水位；仅 handoff-alert 模式预警）") && text.includes("禁言中的角色：（无）") && text.includes("vacant（空缺）") && text.includes("[活]") && text.includes("[冷]")
			&& !text.includes("forensics") && !text.includes("pending") && !text.includes("形态") && !text.includes("alerting")
			&& specified.ok === true && specified.teams.length === 1 && specified.teams[0].name === "beta"
			&& nobody.ok === true && nobody.teams.length === 0 && formatStatusResult(nobody).includes("不是任何团队的现任成员")
			&& missing.ok === false && missing.error.code === "team-not-found");

	const page0 = await runStatus({ core: rt.core, args: { team: "alpha", view: "compact", limit: 2, cursor: 0 }, caller, agents: host.agents });
	const page1 = await runStatus({ core: rt.core, args: { team: "alpha", view: "compact", limit: 2, cursor: 2 }, caller, agents: host.agents });
	const compactText = formatStatusResult(page0);
	check("v2-status-compact: view=compact 每行一个角色（team/role: session [活/冷] 或 vacant）+ mode 行（compact 团队标注不监控水位），limit/cursor 分页不重叠、nextCursor 正确；文本含页码/下一页；非法 view/limit invalid-args",
		page0.ok === true && page0.kind === "compact" && page0.data.total === 5 && page0.data.lines.length === 2 && page0.data.nextCursor === 2
			&& page1.ok === true && page1.data.lines.length === 2 && page1.data.nextCursor === 4 && page1.data.lines.every((l) => !page0.data.lines.includes(l))
			&& compactText.includes("compact") && compactText.includes("下一页 cursor=2")
			&& page0.data.lines.some((l) => l.includes("alpha/mode: compact") && l.includes("不监控上下文水位"))
			&& page0.data.lines.some((l) => l.includes("alpha/coordinator") && l.includes("[活]")) && page1.data.lines.some((l) => l.includes("alpha/worker") && l.includes("s-a"))
			&& (await runStatus({ core: rt.core, args: { view: "weird" }, caller, agents: host.agents })).error?.code === "invalid-args"
			&& (await runStatus({ core: rt.core, args: { view: "compact", limit: 0 }, caller, agents: host.agents })).error?.code === "invalid-args");

	const help = await runStatus({ core: rt.core, args: { action: "help" }, caller: "s-nobody", agents: host.agents });
	const helpText = formatStatusResult(help);
	check("v2-status-help: action=help 重写 v2 帮助——提到八个 v2 工具（含 task/handoff）、角色寻址/phone 新授权四选项/roster/team/summon/status/task/handoff、teams-v2.json 与 auth-v2.json；不含旧 rotate/recover/agent-team 形态/forensics 等旧口径",
		help.ok === true && help.kind === "help" && helpText === v2HelpText()
			&& ["team_agency_send", "team_agency_phone", "team_agency_roster", "team_agency_team", "team_agency_summon", "team_agency_status", "team_agency_task", "team_agency_handoff"].every((n) => helpText.includes(n))
			&& helpText.includes("teams-v2.json") && helpText.includes("auth-v2.json") && helpText.includes("始终允许") && helpText.includes("配对")
			&& !helpText.includes("team_agency_rotate") && !helpText.includes("team_agency_recover") && !helpText.includes("forensics") && !helpText.includes("agent-team"));
}

// ---------------------------------------------------------------------------
// 7) Step 2c: role duty field + set-role snapshot injection (systemPrompt.section)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const home = dir("duty-home");
	const sections = [];
	const systemPrompt = {
		getSectionOrder(name) { return name === "TEAM_POLICY" ? 600 : 100; },
		section(spec) { sections.push(spec); return () => { spec._disposed = true; }; },
	};
	let tick = 1_800_100_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => (tick += 1000), systemPrompt,
	});
	const boss = "d-boss", w1 = "d-w1", w2 = "d-w2", w3 = "d-w3";
	for (const id of [boss, w1, w2, w3]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "duty", teamRoot: dir("duty-root") }, boss);
	const teamTool = (args) => runTeamAction({ core: rt.core, args: { team: "duty", ...args }, caller: boss });
	const spec = sections.find((entry) => entry.name === "team-agency:role-duty");
	const promptFor = (id) => spec.text({ agent: { id, session: { id } }, session: { id } });
	const beforeAnyBind = promptFor(w1);

	const dutyV1 = "职责 v1：负责实现与测试。\n权限提示（仅指导，不参与授权）：可读仓库。";
	const add1 = await teamTool({ action: "add-role", role: "worker", duty: dutyV1 });
	const addNoDuty = await teamTool({ action: "add-role", role: "helper" });
	const addVacant = await teamTool({ action: "add-role", role: "vacant-slot", duty: "空岗职责：上任后先读交接。" });
	const roleAfterAdd = (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker");
	const helperRole = (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "helper");

	// non-coordinator cannot edit duty
	const workerAdd = await runTeamAction({ core: rt.core, args: { team: "duty", action: "add-role", role: "rogue", duty: "x" }, caller: w1 });

	// invalid args / unknown role
	const badDutyType = await teamTool({ action: "set-role-duty", role: "worker", duty: 123 });
	const missingDuty = await teamTool({ action: "set-role-duty", role: "worker" });
	const unknownRole = await teamTool({ action: "set-role-duty", role: "ghost", duty: "x" });

	const set1 = await teamTool({ action: "set-role", role: "worker", sessionId: w1 });
	const p1 = promptFor(w1);
	const roster = await runRosterGet({ core: rt.core, args: { action: "get", team: "duty" }, caller: boss });
	const rosterText = formatRosterGet(roster);

	// edit duty: existing bound session keeps its snapshot (stable prompt)
	const edit2 = await teamTool({ action: "set-role-duty", role: "worker", duty: "职责 v2（新增：向 coordinator 汇报）" });
	const p1AfterEdit = promptFor(w1);
	const roleAfterEdit = (await rt.core.getTeam(team.id)).roles.find((r) => r.role === "worker");
	const workerEdit = await runTeamAction({ core: rt.core, args: { team: "duty", action: "set-role-duty", role: "worker", duty: "hack" }, caller: w1 });

	// new binding gets the current duty snapshot
	const set2 = await teamTool({ action: "set-role", role: "worker", sessionId: w2 });
	const p2 = promptFor(w2);
	const p1StillAfterSet2 = promptFor(w1);

	// clear-role does not alter the bound session's prompt snapshot
	const cleared = await teamTool({ action: "clear-role", role: "worker" });
	const p2AfterClear = promptFor(w2);

	// unbind then re-bind -> re-snapshot (w1 gets v2)
	const rebind = await teamTool({ action: "set-role", role: "worker", sessionId: w1 });
	const p1Rebound = promptFor(w1);

	// same-incumbent set-role refreshes snapshot to the latest duty; literal {{...}} preserved
	const edit3 = await teamTool({ action: "set-role-duty", role: "worker", duty: "职责 v3：保留字面量 {{cwd}} 与 {{name}}。" });
	const p1BeforeRefresh = promptFor(w1);
	const refresh = await teamTool({ action: "set-role", role: "worker", sessionId: w1 });
	const p1AfterRefresh = promptFor(w1);

	// bind to a duty-less role -> new empty snapshot withdraws the old instruction
	const setHelper = await teamTool({ action: "set-role", role: "helper", sessionId: w2 });
	const p2Helper = promptFor(w2);

	// claimVacantRole (summon path) also snapshots duty
	const claimed = await rt.core.claimVacantRole(team.id, "vacant-slot", w3, boss);
	const p3 = promptFor(w3);

	// remove-role also does not touch an already-bound session's prompt snapshot
	const addTemp = await teamTool({ action: "add-role", role: "temp", duty: "临时岗位职责：仅移除测试。" });
	const clearHelper = await teamTool({ action: "clear-role", role: "helper" });
	const setTemp = await teamTool({ action: "set-role", role: "temp", sessionId: w2 });
	const p2Temp = promptFor(w2);
	const clearTemp = await teamTool({ action: "clear-role", role: "temp" });
	const removeTemp = await teamTool({ action: "remove-role", role: "temp" });
	const p2TempAfterRemove = promptFor(w2);

	// duty is guidance only: no permission effect (worker cannot broadcast, topology/owner checks unchanged)
	const broadcastByWorker = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "duty", role: "*", message: "worker broadcast attempt" }, sender: w1 });
	const sendToWorker = await runSend({ core: rt.core, delivery: rt.delivery, args: { team: "duty", role: "worker", message: "coordinator msg" }, sender: boss });

	// persistence across runtime reload (same home): snapshot provider still resolves
	const sections2 = [];
	const systemPrompt2 = {
		getSectionOrder: () => 600,
		section(spec2) { sections2.push(spec2); return () => {}; },
	};
	const rt2 = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => (tick += 1000), systemPrompt: systemPrompt2,
	});
	const spec2 = sections2.find((entry) => entry.name === "team-agency:role-duty");
	const p1Reloaded = spec2.text({ agent: { id: w1, session: { id: w1 } }, session: { id: w1 } });
	const p3Reloaded = spec2.text({ agent: { id: w3, session: { id: w3 } }, session: { id: w3 } });

	check("v2-duty-field-and-tool: add-role 收 duty / set-role-duty 仅 coordinator 可改（非 coordinator not-coordinator；duty 非字符串/缺 duty → invalid-args；未知角色 role-not-found）；轮册读写 duty（roster get 显示职责）；set-role 返回正常；section 注册一次（name=team-agency:role-duty、interpolate=false、order=601、replacement/retirement 非空）", 
		spec !== undefined && spec.name === "team-agency:role-duty" && spec.order === 601 && spec.interpolate === false && typeof spec.text === "function" && typeof spec.replacement === "string" && typeof spec.retirement === "string" && sections.length === 1
			&& beforeAnyBind === "" && add1.ok === true && roleAfterAdd?.duty === dutyV1 && addNoDuty.ok === true && helperRole?.duty === "" && addVacant.ok === true
			&& workerAdd.ok === false && workerAdd.error?.code === "not-coordinator" && badDutyType.ok === false && badDutyType.error?.code === "invalid-args"
			&& missingDuty.ok === false && missingDuty.error?.code === "invalid-args" && unknownRole.ok === false && unknownRole.error?.code === "role-not-found"
			&& rosterText.includes("职责（duty）：") && rosterText.includes("负责实现与测试") && rosterText.includes("（未设置）")
			&& fs.existsSync(path.join(home, "duty-snapshots-v2.json")));

	check("v2-duty-snapshot-stability: set-role 绑定那一刻注入 duty 快照（worker 首任 w1 含 v1 文本与指导性说明，其他未绑定会话为空）；改 duty 不影响已绑定会话 prompt（w1 仍 v1，新绑定 w2 得 v2）；set-role 换人后 w1 旧快照仍保留；clear-role 不改 w2 的 prompt；解绑后再绑 w1 重新快照得 v2；同席同 session 再 set-role 刷新为 v3（含字面量 {{cwd}}/{{name}}）；绑到无 duty 角色得空快照并撤回旧指令；claimVacantRole（summon 路径）同样快照；刷新后重新加载 runtime 仍从文件读到 v3 快照", 
		set1.ok === true && p1.includes("## 岗位职责（role duty · 绑定快照）") && p1.includes("团队 duty") && p1.includes("角色 worker") && p1.includes(w1) && p1.includes(dutyV1) && p1.includes("不参与权限判断") && p1.includes("实时名册")
			&& edit2.ok === true && roleAfterEdit?.duty === "职责 v2（新增：向 coordinator 汇报）" && p1AfterEdit === p1 && workerEdit.ok === false && workerEdit.error?.code === "not-coordinator"
			&& set2.ok === true && p2.includes("职责 v2（新增：向 coordinator 汇报）") && !p2.includes(dutyV1) && p1StillAfterSet2 === p1
			&& cleared.ok === true && p2AfterClear === p2
			&& rebind.ok === true && p1Rebound.includes("职责 v2（新增：向 coordinator 汇报）")
			&& edit3.ok === true && p1BeforeRefresh === p1Rebound && refresh.ok === true && p1AfterRefresh.includes("职责 v3：保留字面量 {{cwd}} 与 {{name}}。") && !p1AfterRefresh.includes("职责 v2")
			&& setHelper.ok === true && p2Helper === ""
			&& claimed.roles?.find((r) => r.role === "vacant-slot")?.current === w3 && p3.includes("空岗职责：上任后先读交接。")
			&& addTemp.ok === true && clearHelper.ok === true && setTemp.ok === true && p2Temp.includes("临时岗位职责：仅移除测试。") && clearTemp.ok === true && removeTemp.ok === true && p2TempAfterRemove === p2Temp
			&& p1Reloaded === p1AfterRefresh && p3Reloaded.includes("空岗职责：上任后先读交接。")
			&& fs.existsSync(path.join(home, "duty-snapshots-v2.json")));

	check("v2-duty-no-permission-effect: duty 文本纯指导，不改变权限——worker 的 duty 写明“可读仓库/可广播”文本后仍不能广播（broadcast-coordinator-only）也不能改 duty（not-coordinator）；coordinator→worker 正常投递，拓扑/现任路由判定不变", 
		broadcastByWorker.ok === false && broadcastByWorker.error?.code === "broadcast-coordinator-only"
			&& sendToWorker.ok === true && sendToWorker.delivered === 1 && host.live.get(w1).followups.length >= 1);
}

// ---------------------------------------------------------------------------
// 7b) duty injection failure: set-role fails closed with duty-inject-failed, zero roster change
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const home = dir("duty-fail-home");
	const sections = [];
	const systemPrompt = { getSectionOrder: () => 600, section(spec) { sections.push(spec); return () => {}; } };
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => 1_800_200_000_000, systemPrompt,
		injectRoleDuty: async () => { throw new Error("injected snapshot write failure"); },
	});
	const boss = "f-boss", worker = "f-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "dutyfail", teamRoot: dir("duty-fail-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss, "职责：注入失败测试");
	let coreErr = null;
	try { await rt.core.setRole(team.id, "worker", worker, boss); } catch (error) { coreErr = error; }
	const afterCore = await rt.core.getTeam(team.id);
	const toolFail = await runTeamAction({ core: rt.core, args: { team: "dutyfail", action: "set-role", role: "worker", sessionId: worker }, caller: boss });
	const afterTool = await rt.core.getTeam(team.id);
	const workerRole = afterTool.roles.find((r) => r.role === "worker");
	const snapped = sections.find((s) => s.name === "team-agency:role-duty");
	const promptAfterFail = snapped.text({ agent: { id: worker, session: { id: worker } }, session: { id: worker } });
	check("v2-duty-inject-failed: 注入钩子失败 → core.setRole 抛 duty-inject-failed；team 工具 set-role 返回 ok:false error.code=duty-inject-failed；角色绑定零变更（current 仍 null、history 长度 0、duty 原样保留），快照未写入 → 该会话 prompt 为空", 
		coreErr?.code === "duty-inject-failed" && toolFail.ok === false && toolFail.error?.code === "duty-inject-failed"
			&& afterCore.roles.find((r) => r.role === "worker").current === null && afterCore.roles.find((r) => r.role === "worker").history.length === 0
			&& workerRole.current === null && workerRole.history.length === 0 && workerRole.duty === "职责：注入失败测试"
			&& promptAfterFail === "" && !fs.existsSync(path.join(home, "duty-snapshots-v2.json")));
}

// ---------------------------------------------------------------------------
// 7c) setRole vs task.start race reopened by the async duty snapshot write:
//     final in-flight recheck before the roster write + snapshot rollback
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const home = dir("duty-race-home");
	const sections = [];
	const systemPrompt = { getSectionOrder: () => 600, section(spec) { sections.push(spec); return () => {}; } };
	let tick = 1_800_300_000_000;
	const dutyStore = createDutySnapshotStore({ dataFile: dutySnapshotsFilePath(home), now: () => (tick += 1000) });
	const realInject = createRoleDutyInjector({ store: dutyStore, now: () => (tick += 1000) });
	const boss = "dr-boss", old = "dr-old", replacement = "dr-replace";
	for (const id of [boss, old, replacement]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const arrived = Promise.withResolvers();
	const gate = Promise.withResolvers();
	let paused = false;
	const injectRoleDuty = async (info) => {
		const injection = await realInject(info);
		// Pause AFTER the snapshot atomic write succeeded, only for the replacement bind.
		if (!paused && info.sessionId === replacement && info.role === "worker") {
			paused = true;
			arrived.resolve();
			await gate.promise;
		}
		return injection;
	};
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => (tick += 1000), systemPrompt, dutyStore, injectRoleDuty,
	});
	const team = await rt.core.createTeam({ name: "dutyrace", teamRoot: dir("duty-race-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss, "职责 A：仅测试");
	await rt.core.setRole(team.id, "worker", old, boss);
	const spec = sections.find((s) => s.name === "team-agency:role-duty");
	const promptFor = (id) => spec.text({ agent: { id, session: { id } }, session: { id } });
	const oldPromptBefore = promptFor(old);
	const env = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
	const pendingSet = rt.core.setRole(team.id, "worker", replacement, boss);
	await arrived.promise;
	// While setRole is paused after the snapshot atomic rename, the real task.start succeeds.
	const startDuring = await runTaskAction({ ...env, args: { action: "start", team: "dutyrace", role: "worker", brief: "start during duty snapshot write" }, caller: boss });
	gate.resolve();
	let setError = null;
	try { await pendingSet; } catch (error) { setError = error; }
	const after = await rt.core.getTeam(team.id);
	const workerRole = after.roles.find((r) => r.role === "worker");
	const snapshots = dutyStore.readState();
	check("v2-duty-setrole-start-race: setRole 过完所有 guard 后在 duty 快照原子写期间暂停；此时真实 task.start(worker) 成功 open 绑到旧现任 old；放行后 binder.commit 写名册前复检 in-flight → setRole 以 in-flight-task 拒绝、名册零写（现任仍 old、history 不变），快照 rollback（无 replacement 条目、old 仍原职责 prompt、replacement 无 prompt），任务仍 open 绑 old", 
		startDuring.ok === true && startDuring.status === "open" && setError?.code === "in-flight-task"
			&& workerRole.current === old && workerRole.history.length === 1 && workerRole.history[0].session === old && workerRole.history[0].until === null
			&& snapshots.snapshots.some((s) => s.sessionId === old && s.role === "worker" && s.duty === "职责 A：仅测试")
			&& !snapshots.snapshots.some((s) => s.sessionId === replacement)
			&& promptFor(old) === oldPromptBefore && promptFor(replacement) === ""
			&& startDuring.task?.assigneeSessionId === old && startDuring.task?.status === "open");
}

// ---------------------------------------------------------------------------
// 7d) duty snapshot corruption: existing 0-byte file is NOT an empty store
// ---------------------------------------------------------------------------
{
	const snapA = { sessionId: "s-1", teamId: "t-1", teamName: "x", role: "w", duty: "A", boundAt: "2027-01-02T00:00:00.000Z" };
	const validDoc = JSON.stringify({ schema: "dsh-team-agency/duty-snapshots-v2", snapshots: [snapA] }) + "\n";
	const parseCode = (text) => { try { parseDutySnapshots(text); return "resolved"; } catch (error) { return error?.code; } };
	const parsedEmpty = parseCode("");
	const parsedDup = parseCode(JSON.stringify({ schema: "dsh-team-agency/duty-snapshots-v2", snapshots: [snapA, snapA] }) + "\n");
	const parsedTrunc = parseCode(validDoc.slice(0, -1));
	const parsedBadSchema = parseCode(JSON.stringify({ schema: "wrong", snapshots: [] }) + "\n");
	const parsedOk = parseDutySnapshots(validDoc);
	const host = makeHost();
	const home = dir("duty-empty-home");
	fs.writeFileSync(dutySnapshotsFilePath(home), "");
	const sections = [];
	const systemPrompt = { getSectionOrder: () => 600, section(spec) { sections.push(spec); return () => {}; } };
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => 1_800_400_000_000, systemPrompt,
	});
	const boss = "de-boss", worker = "de-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "dutyempty", teamRoot: dir("duty-empty-root") }, boss);
	await rt.core.addRole(team.id, "worker", boss, "职责：空文件测试");
	const setRes = await runTeamAction({ core: rt.core, args: { team: "dutyempty", action: "set-role", role: "worker", sessionId: worker }, caller: boss });
	const after = await rt.core.getTeam(team.id);
	const wr = after.roles.find((r) => r.role === "worker");
	const fileAfter = fs.readFileSync(dutySnapshotsFilePath(home), "utf8");
	const spec = sections.find((s) => s.name === "team-agency:role-duty");
	const promptAfter = spec.text({ agent: { id: worker, session: { id: worker } }, session: { id: worker } });
	check("v2-duty-snapshots-corrupt-empty: parseDutySnapshots('') 不再当空库 → duty-snapshots-corrupt（只有文件缺失才是空库；重复 sessionId/缺末尾换行/错误 schema 同样 duty-snapshots-corrupt，合法文档可解析）；现存 0 字节快照文件时 team set-role → ok:false duty-inject-failed，名册零变更（worker vacant、history 0、duty 原样），快照文件保持 0 字节不被覆盖，prompt 为空", 
		parsedEmpty === "duty-snapshots-corrupt" && parsedDup === "duty-snapshots-corrupt" && parsedTrunc === "duty-snapshots-corrupt" && parsedBadSchema === "duty-snapshots-corrupt" && parsedOk.snapshots.length === 1
			&& setRes.ok === false && setRes.error?.code === "duty-inject-failed"
			&& wr.current === null && wr.history.length === 0 && wr.duty === "职责：空文件测试"
			&& fileAfter === "" && promptAfter === "");
}
// ---------------------------------------------------------------------------
// 9) Step 3a: send rate limiting (send only, per sender, per target, before ensureLive)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_500_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("rl-home"), now: () => clock, sendRateLimit: { limit: 3, windowMs: 60_000 },
	});
	const boss = "rl-boss", worker = "rl-worker", helper = "rl-helper", cold = "rl-cold";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.addRecord(cold); // cold target: must never be resumed for a rate-limited target
	const team = await rt.core.createTeam({ name: "rl", teamRoot: dir("rl-root") }, boss);
	for (const role of ["worker", "helper", "cold"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	await rt.core.setRole(team.id, "cold", cold, boss);
	const send = (sender, args) => runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "rl", ...args }, sender });
	const w0 = host.live.get(worker).followups.length, h0 = host.live.get(helper).followups.length, b0 = host.live.get(boss).followups.length;
	const c1 = await send(boss, { role: "worker", message: "c1" });
	const wAfterC1 = host.live.get(worker).followups.length;
	const c2 = await send(boss, { roles: ["worker", "helper", "cold"], message: "c2" });
	const wAfterC2 = host.live.get(worker).followups.length, hAfterC2 = host.live.get(helper).followups.length;
	const c3 = await send(boss, { role: "worker", message: "c3" });
	const wAfterC3 = host.live.get(worker).followups.length;
	const workerSend = await send(worker, { role: "coordinator", message: "hi from worker" });
	const bAfterWorkerSend = host.live.get(boss).followups.length;
	clock += 60_001;
	const c4 = await send(boss, { role: "worker", message: "c4" });
	const wAfterC4 = host.live.get(worker).followups.length;
	const exhaust1 = await send(boss, { role: "helper", message: "c5" });
	const hAfterExhaust1 = host.live.get(helper).followups.length;
	const exhaust2 = await send(boss, { role: "worker", message: "c6" });
	const wAfterExhaust2 = host.live.get(worker).followups.length;
	const blockedSend = await send(boss, { role: "helper", message: "c7" });
	const hAfterBlockedSend = host.live.get(helper).followups.length;
	const helperBeforeTask = host.live.get(helper).followups.length;
	const startAfter = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "rl", role: "helper", brief: "task not rate limited" }, caller: boss });
	const hAfterTaskStart = host.live.get(helper).followups.length;
	check("v2-send-rate-limit: 仅 send 按发送方 session 滑动窗口限速（配置 3/60s）；逐目标扣费——coordinator 先 1 对 1 消耗 1，再 roles[worker,helper,cold]：worker/helper delivered（第 2/3 次），cold 第 4 次 refused(reason=rate-limited) 且未 resume/未唤醒；1 对 1 超限同样 refused rate-limited 且目标 followup 不增；每 sender 独立（worker 配额未用可发）；窗口滚过后恢复；task.start 不受 send 限速影响（仍投递）", 
		rt.rateLimiter.limit === 3 && rt.rateLimiter.windowMs === 60_000
			&& c1.ok === true && c1.delivered === 1 && c1.results[0].status === "delivered"
			&& c2.ok === true && c2.delivered === 2 && c2.refused === 1 && c2.results[0].status === "delivered" && c2.results[1].status === "delivered" && c2.results[2].status === "refused" && c2.results[2].reason === "rate-limited" && c2.results[2].role === "cold"
			&& host.resumeCalls.length === 0 && wAfterC1 === w0 + 1 && wAfterC2 === w0 + 2 && hAfterC2 === h0 + 1
			&& c3.ok === false && c3.delivered === 0 && c3.refused === 1 && c3.results[0].status === "refused" && c3.results[0].reason === "rate-limited" && wAfterC3 === w0 + 2
			&& workerSend.ok === true && workerSend.delivered === 1 && bAfterWorkerSend === b0 + 1
			&& c4.ok === true && c4.delivered === 1 && wAfterC4 === w0 + 3
			&& exhaust1.ok === true && exhaust2.ok === true && hAfterExhaust1 === h0 + 2 && wAfterExhaust2 === w0 + 4
			&& blockedSend.ok === false && blockedSend.results[0].reason === "rate-limited" && hAfterBlockedSend === h0 + 2
			&& startAfter.ok === true && startAfter.status === "open" && hAfterTaskStart === helperBeforeTask + 1);
}

// ---------------------------------------------------------------------------
// 10) Step 3a: coordinator temporary mute (block-member / unblock-member, routing-level send-only)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_600_000_000;
	const home = dir("mute-home");
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => clock,
	});
	const boss = "mt-boss", worker = "mt-worker", helper = "mt-helper";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "mute", teamRoot: dir("mute-root") }, boss);
	for (const role of ["worker", "helper"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	const teamTool = (args, who = boss) => runTeamAction({ core: rt.core, blockStore: rt.blockStore, args: { team: "mute", ...args }, caller: who });
	const send = (sender, args, runtime = rt) => runSend({ core: runtime.core, delivery: runtime.delivery, rateLimiter: runtime.rateLimiter, blockStore: runtime.blockStore, taskStore: runtime.taskStore, args: { team: "mute", ...args }, sender });

	// validation/authorization
	const notCoord = await teamTool({ action: "block-member", role: "worker" }, worker);
	const blockCoord = await teamTool({ action: "block-member", role: "coordinator" });
	const ghost = await teamTool({ action: "block-member", role: "ghost" });
	const badDur1 = await teamTool({ action: "block-member", role: "worker", durationMinutes: 0 });
	const badDur2 = await teamTool({ action: "block-member", role: "worker", durationMinutes: 1441 });
	const badDur3 = await teamTool({ action: "block-member", role: "worker", durationMinutes: "30" });
	const badReason = await teamTool({ action: "block-member", role: "worker", reason: "   " });
	const unknownField = await teamTool({ action: "block-member", role: "worker", extra: true });

	const bossFollowupsBefore = host.live.get(boss).followups.length;
	const helperFollowupsBefore = host.live.get(helper).followups.length;
	const workerFollowupsBefore = host.live.get(worker).followups.length;
	const b1 = await teamTool({ action: "block-member", role: "worker", reason: "too chatty" });
	const expectedUntil30 = new Date(clock + 30 * 60_000).toISOString();
	const wSend1 = await send(worker, { role: "coordinator", message: "blocked single" });
	const wSendRoles = await send(worker, { roles: ["coordinator", "helper"], message: "blocked multi" });
	const wBroadcast = await send(worker, { role: "*", message: "blocked broadcast" });
	const bossAfterMutedSends = host.live.get(boss).followups.length;
	const helperAfterMutedSends = host.live.get(helper).followups.length;
	const hSend = await send(helper, { role: "worker", message: "helper can still send to muted worker" });
	const workerAfterHSend = host.live.get(worker).followups.length;

	// blocked member can still done tasks and submit handoff (only send is muted)
	const taskStart = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "start", team: "mute", role: "worker", brief: "muted but working" }, caller: boss });
	const taskDone = await runTaskAction({ core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery, args: { action: "done", team: "mute", taskId: taskStart.taskId, result: "done while muted" }, caller: worker });
	const agc = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
	const handoffSubmit = await runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery, args: { team: "mute", action: "submit", role: "worker", content: agc }, caller: worker });

	// status shows blocked role + expiry
	const stFull = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "mute" }, caller: boss, agents: host.agents, watchdog: rt.watchdog, blockStore: rt.blockStore });
	const stFullText = formatStatusResult(stFull);
	const stCompact = await runStatus({ core: rt.core, taskStore: rt.taskStore, args: { team: "mute", view: "compact", limit: 20 }, caller: boss, agents: host.agents, watchdog: rt.watchdog, blockStore: rt.blockStore });

	// repeat block updates until (single entry per teamId+role)
	clock += 60_000;
	const b2 = await teamTool({ action: "block-member", role: "worker", durationMinutes: 5, reason: "again" });
	const expectedUntil5 = new Date(clock + 5 * 60_000).toISOString();
	const blockState = rt.blockStore.readState(team.teamRoot);
	const workerEntries = blockState.blocks.filter((entry) => entry.teamId === team.id && entry.role === "worker");

	// restart persistence: a new runtime (same home/teamRoot) still sees the mute
	const rt2 = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home, now: () => clock,
	});
	const wSendAfterRestart = await send(worker, { role: "coordinator", message: "still muted after restart" }, rt2);
	// expiry auto-lifts
	clock = Date.parse(expectedUntil5) + 1;
	const wSendAfterExpiry = await send(worker, { role: "coordinator", message: "mute expired" }, rt2);
	const activeAfterExpiry = rt2.blockStore.listActive(team.teamRoot, team.id);
	// early unblock
	const blockHelper = await teamTool({ action: "block-member", role: "helper", durationMinutes: 30 });
	const helperBlockedSend = await send(helper, { role: "coordinator", message: "helper muted" });
	const unblockHelper = await teamTool({ action: "unblock-member", role: "helper" });
	const helperAfterUnblock = await send(helper, { role: "coordinator", message: "helper free" });
	const unblockAgain = await teamTool({ action: "unblock-member", role: "helper" });
	const unblockByMember = await teamTool({ action: "unblock-member", role: "worker" }, worker);

	check("v2-block-member-unblock: block/unblock 仅该队现任 coordinator（worker→not-coordinator；block coordinator→coordinator-protected；未知角色 role-not-found；duration 0/1441/字符串与空 reason/未知字段→invalid-args）；block worker 默认 30 分钟、写 blocks-v2.json、结果写清禁言至 ISO；被禁言 worker 的队内单发/多选/广播均 refused member-blocked 且零投递零唤醒，helper 发消息仍可达被禁言者；task.done 与 handoff.submit 不被拦；status full/compact 显示禁言角色与到期；重复 block 更新 until 且只保留一条；新 runtime 重启仍生效；到期自动解除；unblock 提前解除且幂等", 
		notCoord.ok === false && notCoord.error?.code === "not-coordinator"
			&& blockCoord.error?.code === "coordinator-protected" && ghost.error?.code === "role-not-found"
			&& badDur1.error?.code === "invalid-args" && badDur2.error?.code === "invalid-args" && badDur3.error?.code === "invalid-args" && badReason.error?.code === "invalid-args" && unknownField.error?.code === "invalid-args"
			&& b1.ok === true && b1.blocked.role === "worker" && b1.blocked.blockedUntil === expectedUntil30 && b1.blocked.reason === "too chatty" && typeof b1.message === "string" && b1.message.includes("禁言至") && b1.message.includes("仅阻止") && b1.message.includes("向用户报告")
			&& wSend1.ok === false && wSend1.error?.code === "member-blocked" && wSend1.results.length === 0 && wSendRoles.ok === false && wSendRoles.error?.code === "member-blocked" && wBroadcast.ok === false && wBroadcast.error?.code === "member-blocked"
			&& bossAfterMutedSends === bossFollowupsBefore && helperAfterMutedSends === helperFollowupsBefore
			&& hSend.ok === true && workerAfterHSend === workerFollowupsBefore + 1
			&& taskStart.ok === true && taskDone.ok === true && taskDone.task.status === "done" && handoffSubmit.ok === true && handoffSubmit.handoffId === "h-1"
			&& stFull.ok === true && stFull.teams[0].blocks.length === 1 && stFull.teams[0].blocks[0].role === "worker" && stFull.teams[0].blocks[0].blockedUntil === expectedUntil30
			&& stFullText.includes("禁言中的角色") && stFullText.includes("worker：禁言至 " + expectedUntil30) && stFullText.includes("too chatty")
			&& stCompact.ok === true && stCompact.data.lines.some((line) => line.includes("mute/block:worker until=" + expectedUntil30))
			&& b2.ok === true && b2.blocked.blockedUntil === expectedUntil5 && workerEntries.length === 1 && workerEntries[0].blockedUntil === expectedUntil5 && workerEntries[0].reason === "again"
			&& wSendAfterRestart.ok === false && wSendAfterRestart.error?.code === "member-blocked"
			&& wSendAfterExpiry.ok === true && wSendAfterExpiry.delivered === 1 && activeAfterExpiry.length === 0
			&& blockHelper.ok === true && helperBlockedSend.ok === false && helperBlockedSend.error?.code === "member-blocked"
			&& unblockHelper.ok === true && unblockHelper.removed === true && unblockHelper.wasActive === true && helperAfterUnblock.ok === true && helperAfterUnblock.delivered === 1
			&& unblockAgain.ok === true && unblockAgain.removed === false && unblockByMember.ok === false && unblockByMember.error?.code === "not-coordinator");
}

// ---------------------------------------------------------------------------
// 10b) block store: strict parse fail-closed + teamId isolation across recreate
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_700_000_000;
	const home = dir("muteiso-home");
	const rt = createV2Runtime({ ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] }, home, now: () => clock });
	const boss = "bi-boss", worker = "bi-worker", boss2 = "bi-boss2";
	for (const id of [boss, worker, boss2]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const root = dir("muteiso-root");
	const teamA = await rt.core.createTeam({ name: "muteiso", teamRoot: root }, boss);
	await rt.core.addRole(teamA.id, "worker", boss);
	await rt.core.setRole(teamA.id, "worker", worker, boss);
	const b = await runTeamAction({ core: rt.core, blockStore: rt.blockStore, args: { team: "muteiso", action: "block-member", role: "worker", durationMinutes: 30 }, caller: boss });
	const deleted = await rt.core.deleteTeam(teamA.id, boss, { confirm: () => true });
	const teamB = await rt.core.createTeam({ name: "muteiso", teamRoot: root }, boss2);
	await rt.core.addRole(teamB.id, "worker", boss2);
	await rt.core.setRole(teamB.id, "worker", worker, boss2);
	const sendNew = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "muteiso", role: "coordinator", message: "new team send" }, sender: worker });
	const newActive = rt.blockStore.listActive(root, teamB.id);
	// strict parse fail-closed: corrupt blocks file blocks send before any wake; tool returns blocks-v2-corrupt
	fs.writeFileSync(blocksV2FilePath(root), "{not-json}\n");
	const beforeSend = host.live.get(boss2).followups.length;
	const corruptSend = await runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "muteiso", role: "coordinator", message: "must fail closed" }, sender: worker });
	const corruptBlock = await runTeamAction({ core: rt.core, blockStore: rt.blockStore, args: { team: "muteiso", action: "unblock-member", role: "worker" }, caller: boss2 });
	const parsedEmpty = (() => { try { parseBlockState(""); return "resolved"; } catch (error) { return error?.code; } })();
	const parsedTrunc = (() => { try { parseBlockState(JSON.stringify({ schema: "dsh-team-agency/blocks-v2", blocks: [] })); return "resolved"; } catch (error) { return error?.code; } })();
	check("v2-block-teamid-and-corrupt: 同名同 teamRoot 重建的新 team（新 teamId）不继承旧队禁言（worker 在新队可发送，listActive 为空）；blocks-v2.json 损坏（非法 JSON/0 字节/缺末尾换行）→ send 以 blocks-v2-corrupt fail-closed 拒绝且零投递零唤醒，unblock team 工具返回 blocks-v2-corrupt；旧记录仍按旧 teamId 隔离", 
		b.ok === true && deleted.deleted === true && teamA.id !== teamB.id && sendNew.ok === true && sendNew.delivered === 1 && newActive.length === 0
			&& corruptSend.ok === false && corruptSend.error?.code === "blocks-v2-corrupt" && host.live.get(boss2).followups.length === beforeSend
			&& corruptBlock.ok === false && corruptBlock.error?.code === "blocks-v2-corrupt"
			&& parsedEmpty === "blocks-v2-corrupt" && parsedTrunc === "blocks-v2-corrupt");
}

// ---------------------------------------------------------------------------
// 11) Step 3a: applyV2 starts the watchdog inside ctx.effect and dispose clears it
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const home = dir("apply-3a-home");
	const registered = [];
	const disposers = [];
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const ctx = {
		agents: host.agents, sessionQuery: host.sessionQuery,
		get: (name) => host.services[name],
		effect(fn, label) { const dispose = fn(); disposers.push({ label, dispose }); return () => { if (typeof dispose === "function") dispose(); }; },
		tools: { register(definition) { registered.push(definition); return () => {}; } },
		logger: { warn() {} },
	};
	let runtime;
	try {
		runtime = applyV2(ctx);
	} finally {
		if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
	}
	await new Promise((resolve) => setImmediate(resolve));
	const watchdogDisposer = disposers.find((entry) => typeof entry.label === "string" && entry.label.includes("task-watchdog"));
	const runningBeforeDispose = runtime.watchdog?.running === true;
	if (watchdogDisposer !== undefined && typeof watchdogDisposer.dispose === "function") watchdogDisposer.dispose();
	check("v2-watchdog-apply-lifecycle: applyV2 在 ctx.effect 中启动 task watchdog（runtime.watchdog.running=true，定时器 unref）并在卸载/dispose 时清理（running=false）；工具注册仍为 8 个", 
		runtime !== undefined && runtime.watchdog !== null && runtime.watchdog !== undefined && runningBeforeDispose === true && watchdogDisposer !== undefined
			&& runtime.watchdog.running === false && registered.length === 8);
}

// ---------------------------------------------------------------------------
// 12) Step 3a block race: block-member succeeds while send awaits target ensureLive
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("blockrace-home"), now: () => 1_800_990_000_000,
	});
	const boss = "bkr-boss", worker = "bkr-worker", helper = "bkr-helper";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "blockrace", teamRoot: dir("blockrace-root") }, boss);
	for (const role of ["worker", "helper"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	const arrived = Promise.withResolvers();
	const gate = Promise.withResolvers();
	let armed = false;
	const slowDelivery = {
		...rt.delivery,
		async ensureLive(id, opts) {
			const live = await rt.delivery.ensureLive(id, opts);
			if (armed && id === helper) {
				armed = false;
				arrived.resolve();
				await gate.promise;
			}
			return live;
		},
	};
	const helperAgent = host.live.get(helper);
	const followupsBefore = helperAgent.followups.length;
	const steersBefore = helperAgent.steers.length;
	armed = true;
	const pendingSend = runSend({
		core: rt.core, delivery: slowDelivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore,
		args: { team: "blockrace", role: "helper", message: "must not deliver after mute" }, sender: worker,
	});
	await arrived.promise;
	const blockNow = await runTeamAction({ core: rt.core, blockStore: rt.blockStore, args: { team: "blockrace", action: "block-member", role: "worker", durationMinutes: 10, reason: "blocked during send" }, caller: boss });
	gate.resolve();
	const sendResult = await pendingSend;
	check("v2-send-block-race: send 通过路由预检后暂停在目标 ensureLive；期间 coordinator block-member(worker) 成功；放行后 post-ensureLive 复核发现 sender 已被禁言 → 该目标 refused(member-blocked)、不投递不唤醒（helper followup/steer 计数不变），send 顶层 ok:false", 
		blockNow.ok === true && sendResult.ok === false && sendResult.delivered === 0 && sendResult.refused === 1
			&& sendResult.results[0].status === "refused" && sendResult.results[0].reason === "member-blocked"
			&& helperAgent.followups.length === followupsBefore && helperAgent.steers.length === steersBefore);
}

// ---------------------------------------------------------------------------
// 13) Step 3a block duration precision/validation (1e-6 minutes, NaN/Infinity/...)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_995_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("bindur-home"), now: () => clock,
	});
	const boss = "bd-boss", worker = "bd-worker", helper = "bd-helper";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	const team = await rt.core.createTeam({ name: "bindur", teamRoot: dir("bindur-root") }, boss);
	for (const role of ["worker", "helper"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	const teamTool = (args) => runTeamAction({ core: rt.core, blockStore: rt.blockStore, args: { team: "bindur", ...args }, caller: boss });
	const send = (args) => runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "bindur", ...args }, sender: worker });
	const tiny = await teamTool({ action: "block-member", role: "worker", durationMinutes: 1e-6 });
	let parseErr = null;
	let parsed = null;
	try { parsed = parseBlockState(fs.readFileSync(blocksV2FilePath(team.teamRoot), "utf8")); } catch (error) { parseErr = error?.code ?? String(error); }
	const sentWhileMuted = parsed === null ? null : await send({ role: "coordinator", message: "tiny mute active" });
	clock += 2;
	const sentAfterTiny = await send({ role: "coordinator", message: "tiny mute expired" });
	const invalids = [NaN, Infinity, -Infinity, -1, 0, "5", null, 1441];
	const invalidResults = [];
	for (const value of invalids) {
		invalidResults.push(await teamTool({ action: "block-member", role: "helper", durationMinutes: value }));
	}
	const maxOk = await teamTool({ action: "block-member", role: "helper", durationMinutes: 1440 });
	check("v2-block-duration-precision: durationMinutes=1e-6（有效区间极小正数）按最小 1ms 归一——block 成功、blockedUntil=blockedAt+1ms>blockedAt、blocks-v2.json 可严格解析（绝不 blocks-v2-corrupt）、同一时刻 send 被 member-blocked；+2ms 后到期自动放行；NaN/±Infinity/-1/0/字符串/null/1441 均 invalid-args（不写/不改状态）；1440 上限接受（1440 分钟）", 
		tiny.ok === true && tiny.blocked.blockedAt !== undefined && Date.parse(tiny.blocked.blockedUntil) - Date.parse(tiny.blocked.blockedAt) === 1
			&& parseErr === null && parsed !== null && parsed.blocks.some((entry) => entry.teamId === team.id && entry.role === "worker" && entry.blockedUntil === tiny.blocked.blockedUntil)
			&& sentWhileMuted.ok === false && sentWhileMuted.error?.code === "member-blocked"
			&& sentAfterTiny.ok === true && sentAfterTiny.delivered === 1
			&& invalidResults.every((result) => result.ok === false && result.error?.code === "invalid-args")
			&& maxOk.ok === true && Date.parse(maxOk.blocked.blockedUntil) - Date.parse(maxOk.blocked.blockedAt) === 1440 * 60_000);
}

// ---------------------------------------------------------------------------
// 14) Step 3a strict ISO timestamps: blocks/duty reject loose date strings
// ---------------------------------------------------------------------------
{
	const blockEntry = (over = {}) => ({ teamId: "tid", role: "worker", blockedAt: "2027-01-02T00:00:00.000Z", blockedUntil: "2027-01-02T01:00:00.000Z", by: "boss", reason: "", ...over });
	const blockDoc = (entries) => JSON.stringify({ schema: "dsh-team-agency/blocks-v2", blocks: entries }) + "\n";
	const blockCode = (text) => { try { parseBlockState(text); return "resolved"; } catch (error) { return error?.code; } };
	const badUntilLoose = blockCode(blockDoc([blockEntry({ blockedUntil: "1/1/2099" })]));
	const badUntilNoTz = blockCode(blockDoc([blockEntry({ blockedUntil: "2099-01-01T00:00:00" })]));
	const badBlockedAtLoose = blockCode(blockDoc([blockEntry({ blockedAt: "1/1/2099" })]));
	const goodBlock = blockCode(blockDoc([blockEntry()]));
	const snapDoc = (boundAt) => JSON.stringify({ schema: "dsh-team-agency/duty-snapshots-v2", snapshots: [{ sessionId: "s-1", teamId: "tid", teamName: "t", role: "w", duty: "d", boundAt }] }) + "\n";
	const dutyCode = (text) => { try { parseDutySnapshots(text); return "resolved"; } catch (error) { return error?.code; } };
	const badDutyLoose = dutyCode(snapDoc("1/1/2099"));
	const badDutyNoTz = dutyCode(snapDoc("2099-01-01T00:00:00"));
	const goodDuty = dutyCode(snapDoc("2027-01-02T00:00:00.000Z"));
	check("v2-strict-iso-blocks-duty: blocks-v2 的 blockedUntil/blockedAt 与 duty-snapshots-v2 的 boundAt 统一严格完整 ISO8601——'1/1/2099'、缺时区均→blocks-v2-corrupt / duty-snapshots-corrupt（不生效）；合法完整 ISO 通过", 
		badUntilLoose === "blocks-v2-corrupt" && badUntilNoTz === "blocks-v2-corrupt" && badBlockedAtLoose === "blocks-v2-corrupt" && goodBlock === "resolved"
			&& badDutyLoose === "duty-snapshots-corrupt" && badDutyNoTz === "duty-snapshots-corrupt" && goodDuty === "resolved");
}

// ---------------------------------------------------------------------------
// 15) Step 3b: context watch — threshold math / compaction policy
// ---------------------------------------------------------------------------
{
	const w272 = computeContextThresholds({ contextWindow: 272000, thresholdPercent: 70 });
	const w262_82 = computeContextThresholds({ contextWindow: 262144, thresholdPercent: 82 });
	const w262_83 = computeContextThresholds({ contextWindow: 262144, thresholdPercent: 83 });
	const w131_70 = computeContextThresholds({ contextWindow: 131072, thresholdPercent: 70 });
	const w131_50 = computeContextThresholds({ contextWindow: 131072, thresholdPercent: 50 });
	const cfg = { thresholdRatio: 0.9, headroomTokens: 32768, modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.8, headroomTokens: 16384 }] };
	const polDefault = resolveCompactionPolicy(null, { lastUsed: { provider: "p", model: "m" } });
	const polOther = resolveCompactionPolicy(cfg, { lastUsed: { provider: "p", model: "other" } });
	const polModel = resolveCompactionPolicy(cfg, { lastUsed: { provider: "p", model: "m" } });
	const w272Model = computeContextThresholds({ contextWindow: 272000, thresholdPercent: 70, thresholdRatio: polModel.thresholdRatio, headroomTokens: polModel.headroomTokens });
	check("v2-context-thresholds: A=ceil(W×p/100)、T=floor(min(W×r,W−H))、5 个百分点余量严格不等式——W=272000,p=70→A=190400,T=239232 通过；W=262144 p=82 通过 / p=83 拒；W=131072 p=70 拒（恰等于阈值）/ p=50 通过；compaction 默认 r=0.9/H=32768，modelPolicies 命中覆盖为 0.8/16384（W=272000 得 T=217600）",
		DEFAULT_CONTEXT_THRESHOLD_PERCENT === 70 && DEFAULT_COMPACTION_RATIO === 0.9 && DEFAULT_COMPACTION_HEADROOM_TOKENS === 32768
			&& w272.valid === true && w272.A === 190400 && w272.T === 239232 && w272.tierStepTokens === 13600
			&& w262_82.valid === true && w262_82.A === 214959 && w262_83.valid === false && w262_83.reason === "invalid-threshold"
			&& w131_70.valid === false && w131_50.valid === true
			&& polDefault.source === "default" && polDefault.thresholdRatio === 0.9 && polDefault.headroomTokens === 32768
			&& polOther.source === "config" && polOther.thresholdRatio === 0.9 && polModel.source === "model-policy" && polModel.thresholdRatio === 0.8 && polModel.headroomTokens === 16384
			&& w272Model.valid === true && w272Model.T === 217600);
}

// ---------------------------------------------------------------------------
// 16) Step 3b: team config validation (create/set-context-watch, defaults, zero write)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const boss = "cvc-boss", worker = "cvc-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 100000, contextWindow: 272000 } });
	const team = await rt.core.createTeam({ name: "cvch", teamRoot: dir("cvch-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	const tool = (args, who = boss) => runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cvch", ...args }, caller: who });
	const validTop = await tool({ action: "set-context-watch", thresholdPercent: 65 });
	const validAll = await tool({ action: "set-context-watch", roles: "all" });
	const validBack = await tool({ action: "set-context-watch", roles: ["worker"], thresholdPercent: 70 });
	const bytesBeforeInvalid = fs.readFileSync(rt.dataFile);
	const invalid90 = await tool({ action: "set-context-watch", thresholdPercent: 90 });
	const bytesAfterInvalid = fs.readFileSync(rt.dataFile);
	const badArgs = [];
	for (const bad of [
		{ action: "set-context-watch", thresholdPercent: 70.5 },
		{ action: "set-context-watch", thresholdPercent: 0 },
		{ action: "set-context-watch", thresholdPercent: 100 },
		{ action: "set-context-watch", thresholdPercent: "70" },
		{ action: "set-context-watch" },
		{ action: "set-context-watch", roles: [] },
		{ action: "set-context-watch", roles: ["ghost"] },
		{ action: "set-context-watch", roles: ["coordinator"] },
		{ action: "set-context-watch", thresholdPercent: 65, extra: 1 },
	]) badArgs.push(await tool(bad));
	const notCoord = await tool({ action: "set-context-watch", thresholdPercent: 65 }, worker);
	const compactTeam = await rt.core.createTeam({ name: "cvccompact", teamRoot: dir("cvccompact-root") }, boss);
	const compactSet = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cvccompact", action: "set-context-watch", thresholdPercent: 65 }, caller: boss });
	const cvcbadRoot = dir("cvcbad-root");
	const compactCreateWatch = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { action: "create", team: "cvcbad", teamRoot: cvcbadRoot, contextWatch: { thresholdPercent: 70 } }, caller: boss, ...teamForm("cvcbad", cvcbadRoot, "compact") });
	const cvcbad2Root = dir("cvcbad2-root");
	const handoffBadCreate = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { action: "create", team: "cvcbad2", teamRoot: cvcbad2Root, contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, foo: 1 } }, caller: boss, ...teamForm("cvcbad2", cvcbad2Root, "handoff-alert") });
	const defaultTeam = await rt.core.createTeam({ name: "cvcdefault", teamRoot: dir("cvcdefault-root"), contextMode: "handoff-alert" }, boss);
	const doc = JSON.parse(fs.readFileSync(rt.dataFile, "utf8"));
	const rawTeam = doc.teams.find((entry) => entry.id === defaultTeam.id);
	delete rawTeam.contextWatch;
	fs.writeFileSync(rt.dataFile, JSON.stringify(doc, null, 2) + "\n");
	const reloaded = (await rt.core.listTeams()).find((entry) => entry.id === defaultTeam.id);
	const team2 = await rt.core.createTeam({ name: "cvcdel", teamRoot: dir("cvcdel-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team2.id, "worker", boss);
	await rt.core.removeRole(team2.id, "worker", boss);
	const delOnly = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cvcdel", action: "set-context-watch", thresholdPercent: 65 }, caller: boss });
	const delAll = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cvcdel", action: "set-context-watch", roles: "all", thresholdPercent: 65 }, caller: boss });
	check("v2-contextwatch-config-validation: create handoff 省略 contextWatch→默认{70,\"all\"}；旧档 handoff-alert 缺 contextWatch 读取归一默认；set-context-watch 整数 1–99、roles=all 或已存在非 coordinator 角色 → 成功；70.5/0/100/字符串/缺少参数/空 roles/未知字段→invalid-args；角色不存在→role-not-found、coordinator→reserved-role、非 coordinator 调用→not-coordinator、compact→invalid-context-watch；活动窗口 70% 通过、90%→invalid-threshold 且 state 文件零写入；被删角色在仅改阈值时忽略、全删光要求显式重设 roles",
		validTop.ok === true && validTop.team.contextWatch.thresholdPercent === 65 && JSON.stringify(validTop.team.contextWatch.roles) === JSON.stringify(["worker"])
			&& validAll.ok === true && validAll.team.contextWatch.roles === "all"
			&& validBack.ok === true && validBack.team.contextWatch.thresholdPercent === 70 && JSON.stringify(validBack.team.contextWatch.roles) === JSON.stringify(["worker"])
			&& invalid90.ok === false && invalid90.error?.code === "invalid-threshold" && bytesBeforeInvalid.equals(bytesAfterInvalid)
			&& badArgs[0].error?.code === "invalid-args" && badArgs[1].error?.code === "invalid-args" && badArgs[2].error?.code === "invalid-args"
			&& badArgs[3].error?.code === "invalid-args" && badArgs[4].error?.code === "invalid-args" && badArgs[5].error?.code === "invalid-args"
			&& badArgs[6].error?.code === "role-not-found" && badArgs[7].error?.code === "reserved-role" && badArgs[8].error?.code === "invalid-args"
			&& notCoord.ok === false && notCoord.error?.code === "not-coordinator"
			&& compactSet.ok === false && compactSet.error?.code === "invalid-context-watch"
			&& compactCreateWatch.ok === false && compactCreateWatch.error?.code === "invalid-context-watch"
			&& handoffBadCreate.ok === false && handoffBadCreate.error?.code === "invalid-context-watch"
			&& defaultTeam.contextWatch.thresholdPercent === 70 && defaultTeam.contextWatch.roles === "all"
			&& reloaded.contextWatch.thresholdPercent === 70 && reloaded.contextWatch.roles === "all"
			&& delOnly.ok === false && delOnly.error?.code === "invalid-context-watch"
			&& delAll.ok === true && delAll.team.contextWatch.roles === "all" && delAll.team.contextWatch.thresholdPercent === 65);
}

// ---------------------------------------------------------------------------
// 17) Step 3b: alert cycle — scope, once per tier, fallback/re-rise, role/config reset, compact silent
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_000_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwalert-home"), now: () => clock, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwa-boss", worker = "cwa-worker", helper = "cwa-helper";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwalert", teamRoot: dir("cwalert-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	for (const role of ["worker", "helper"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	team = await rt.core.getTeam(team.id);
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	host.observe(helper, { contextPressure: { pressureTokens: 271000, contextWindow: 272000 } });
	host.observe(boss, { contextPressure: { pressureTokens: 271000, contextWindow: 272000 } });
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const helperAgent = host.live.get(helper);
	const m1 = bossAgent.followups[0]?.content?.[0]?.text ?? "";
	const snap1 = await rt.contextWatcher.describeTeam(team);
	await rt.contextWatcher.tick();
	const afterDedupe = bossAgent.followups.length;
	host.observe(worker, { contextPressure: { pressureTokens: 150000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const snapDrop = await rt.contextWatcher.describeTeam(team);
	host.observe(worker, { contextPressure: { pressureTokens: 191000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const m2 = bossAgent.followups[1]?.content?.[0]?.text ?? "";
	host.observe(worker, { contextPressure: { pressureTokens: 205000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const m3 = bossAgent.followups[2]?.content?.[0]?.text ?? "";
	// Role incumbent change: new live session above threshold.
	host.live.set("cwa-worker2", makeAgent("cwa-worker2", "idle")); host.addRecord("cwa-worker2");
	host.observe("cwa-worker2", { contextPressure: { pressureTokens: 210000, contextWindow: 272000 } });
	const swap = await rt.core.setRole(team.id, "worker", "cwa-worker2", boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.tick();
	const m4 = bossAgent.followups[3]?.content?.[0]?.text ?? "";
	const snapSwap = await rt.contextWatcher.describeTeam(team);
	// Config change: lower threshold to 65% -> config signature resets the tier.
	const cfgChange = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwalert", action: "set-context-watch", thresholdPercent: 65 }, caller: boss });
	if (cfgChange.ok === true) team = cfgChange.team;
	await rt.contextWatcher.tick();
	const m5 = bossAgent.followups[4]?.content?.[0]?.text ?? "";
	const snapCfg = await rt.contextWatcher.describeTeam(team);
	// Compact team is never watched even at 99%.
	host.live.set("cwa-compact-w", makeAgent("cwa-compact-w", "idle")); host.addRecord("cwa-compact-w");
	host.observe("cwa-compact-w", { contextPressure: { pressureTokens: 269000, contextWindow: 272000 } });
	const compactTeam = await rt.core.createTeam({ name: "cwa-compact", teamRoot: dir("cwacompact-root"), contextMode: "compact" }, boss);
	await rt.core.addRole(compactTeam.id, "worker", boss);
	await rt.core.setRole(compactTeam.id, "worker", "cwa-compact-w", boss);
	await rt.contextWatcher.tick();
	const afterCompact = bossAgent.followups.length;
	const snapCompact = await rt.contextWatcher.describeTeam(compactTeam);
	rt.contextWatcher.dispose();
	check("v2-context-watch-alert-cycle: 仅 handoff-alert 且在 scope（roles=[worker]）的活动会话越线提醒 coordinator——首报 1 次（含角色/会话/tokens/W/percent/阈值/A/T/建议 handoff+set-role/不自动换人）；helper 与 coordinator 高水位不入 scope 不报；同档重复 tick 不重复；回落低于 A 后不再报、再升重报（第2次）；涨到下一档（205000 → 第2档）再报（第3次）；换人（新 session）重置后再报（第4次）；配置阈值 70→65 重置后再报（第5次）；compact 团队 99% 不报、describeTeam 空读数",
		m1.includes("上下文水位预警") && m1.includes("第 1 次") && m1.includes("worker") && m1.includes(worker) && m1.includes("200000") && m1.includes("272000") && m1.includes("73.5%")
			&& m1.includes("预警阈值：70%") && m1.includes("A=190400") && m1.includes("T=239232") && m1.includes("handoff") && m1.includes("set-role") && m1.includes("不会自动换人")
			&& bossAgent.followups.length >= 5 && helperAgent.followups.length === 0
			&& snap1.rows.length === 1 && snap1.rows[0].role === "worker" && snap1.rows[0].above === true && snap1.rows[0].tier === 1 && snap1.rows[0].alertCount === 1
			&& afterDedupe === 1
			&& snapDrop.rows[0].above === false && snapDrop.rows[0].alertCount === 1
			&& m2.includes("第 2 次") && m3.includes("第 3 次") && m3.includes("第 2 档")
			&& swap?.roles?.find((r) => r.role === "worker")?.current === "cwa-worker2" && m4.includes("第 4 次") && m4.includes("cwa-worker2") && snapSwap.rows[0].sessionId === "cwa-worker2" && snapSwap.rows[0].alertCount === 4
			&& cfgChange.ok === true && m5.includes("第 5 次") && m5.includes("预警阈值：65%") && m5.includes("第 3 档") && snapCfg.rows[0].thresholdPercent === 65 && snapCfg.rows[0].alertCount === 5
			&& afterCompact === 5 && snapCompact.rows.length === 0);
}

// ---------------------------------------------------------------------------
// 18) Step 3b: cold sessions are skipped (historical observeSession snapshot never used as live)
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwcold-home"), now: () => 1_800_100_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwc-boss", cold = "cwc-worker";
	host.live.set(boss, makeAgent(boss, "idle")); host.addRecord(boss);
	host.addRecord(cold); // persisted but NOT live
	host.observe(cold, { contextPressure: { pressureTokens: 270000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwcold", teamRoot: dir("cwcold-root"), contextMode: "handoff-alert" }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", cold, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const snapCold = await rt.contextWatcher.describeTeam(team);
	const afterCold = bossAgent.followups.length;
	// Session becomes active: now the live pressure is read and the alert fires.
	host.live.set(cold, makeAgent(cold, "idle"));
	await rt.contextWatcher.tick();
	const snapLive = await rt.contextWatcher.describeTeam(team);
	rt.contextWatcher.dispose();
	check("v2-context-watch-cold-skipped: 冷会话（agents.get 无活动代理）即使 observeSession 能读到历史快照 270000/272000 也跳过——不提醒、describeTeam rows 空且 coldRoles=[worker]；变为活动会话后才按实时压力提醒 1 次（rows 含 worker、alertCount=1）",
		afterCold === 0 && snapCold.rows.length === 0 && JSON.stringify(snapCold.coldRoles) === JSON.stringify(["worker"])
			&& bossAgent.followups.length === 1 && snapLive.rows.length === 1 && snapLive.rows[0].role === "worker" && snapLive.rows[0].alertCount === 1 && snapLive.rows[0].pressureTokens === 270000);
}

// ---------------------------------------------------------------------------
// 19) Step 3b: delivery failure does not throw / does not count / retries next tick
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwfail-home"), now: () => 1_800_200_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwf-boss", worker = "cwf-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwfail", teamRoot: dir("cwfail-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	const origEnsure = rt.delivery.ensureLive.bind(rt.delivery);
	let fail = true;
	rt.delivery.ensureLive = async (...args) => fail ? { ok: false, reason: "resume-failed", detail: "injected ensureLive failure" } : origEnsure(...args);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const snapFail = await rt.contextWatcher.describeTeam(team);
	const afterFail = bossAgent.followups.length;
	fail = false;
	await rt.contextWatcher.tick();
	const snapOk = await rt.contextWatcher.describeTeam(team);
	rt.contextWatcher.dispose();
	check("v2-context-watch-delivery-failure: 提醒投递失败（coordinator ensureLive 注入失败）不崩溃、不把档位标为已提醒（alertCount=0、lastError 含 resume-failed）；下轮 tick 重试成功（boss 收到 1 条、alertCount=1、lastError 清空）",
		afterFail === 0 && snapFail.rows[0].alertCount === 0 && snapFail.rows[0].above === true && String(snapFail.rows[0].lastError ?? "").includes("resume-failed")
			&& bossAgent.followups.length === 1 && snapOk.rows[0].alertCount === 1 && snapOk.rows[0].lastError === null);
}

// ---------------------------------------------------------------------------
// 20) Step 3b: runtime invalid threshold is never misreported; failed turn is no-reading
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwinv-home"), now: () => 1_800_300_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwi-boss", worker = "cwi-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwinv", teamRoot: dir("cwinv-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	host.observe(worker, { contextPressure: { pressureTokens: 90000, contextWindow: 100000 } });
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const snapInvalid = await rt.contextWatcher.describeTeam(team);
	const statusInvalid = formatStatusResult(await runStatus({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwinv" }, caller: boss, agents: host.agents }));
	const afterInvalid = bossAgent.followups.length;
	// A failed turn only exposes {surfaceTokens:0}: no window/tokens -> no reading, never 0%.
	host.observe(worker, { contextPressure: { surfaceTokens: 0 } });
	await rt.contextWatcher.tick();
	const snapNoRead = await rt.contextWatcher.describeTeam(team);
	const statusNoRead = formatStatusResult(await runStatus({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwinv" }, caller: boss, agents: host.agents }));
	rt.contextWatcher.dispose();
	check("v2-context-watch-invalid-runtime: 运行时窗口 W=100000 下阈值 70% 不满足余量 → 不报警（boss 0 条）、row.valid=false/invalidReason=invalid-threshold/above=false、status 标配置不合法且不报警；失败 turn 仅 {surfaceTokens:0} → 无有效读数（available=false）而非 0% 压力、不报警、status 标无有效水位读数",
		afterInvalid === 0 && snapInvalid.rows[0].available === true && snapInvalid.rows[0].valid === false && snapInvalid.rows[0].invalidReason === "invalid-threshold" && snapInvalid.rows[0].above === false
			&& statusInvalid.includes("配置不合法") && statusInvalid.includes("不报警")
			&& snapNoRead.rows[0].available === false && snapNoRead.rows[0].above === false && snapNoRead.rows[0].valid === false
			&& statusNoRead.includes("无有效水位读数") && statusNoRead.includes("不视为 0%") && bossAgent.followups.length === 0);
}

// ---------------------------------------------------------------------------
// 21) Step 3b: live projection source preferred; compaction model policy override used
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const projectionCalls = [];
	host.services.sessionProjections = {
		getProjections(session, names) {
			projectionCalls.push({ id: session?.id, names });
			return {
				contextPressure: { pressureTokens: 200000, contextWindow: 272000 },
				modelSelection: { lastUsed: { provider: "p", model: "m" } },
			};
		},
	};
	let clock = 1_800_400_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwproj-home"), now: () => clock, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
		getCompactionConfig: () => ({ thresholdRatio: 0.9, headroomTokens: 32768, modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.8, headroomTokens: 16384 }] }),
	});
	const boss = "cwp-boss", worker = "cwp-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwproj", teamRoot: dir("cwproj-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	const set70 = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwproj", action: "set-context-watch", thresholdPercent: 70 }, caller: boss });
	const set75 = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwproj", action: "set-context-watch", thresholdPercent: 75 }, caller: boss });
	await rt.contextWatcher.start();
	const snap = await rt.contextWatcher.describeTeam(team);
	const msg = host.live.get(boss).followups[0]?.content?.[0]?.text ?? "";
	rt.contextWatcher.dispose();
	check("v2-context-watch-projection-and-model-policy: 优先用 sessionProjections.getProjections(agent.session,[\"contextPressure\",\"modelSelection\"]) 取实时读数；compaction 配置的 modelPolicies 命中模型 p/m 覆盖为 r=0.8/H=16384（W=272000→T=217600）——阈值 70% 通过、75% 因恰等于压缩点−5% 边界→invalid-threshold；提醒正文含 r=0.8 与 H=16384",
		set70.ok === true && set75.ok === false && set75.error?.code === "invalid-threshold"
			&& projectionCalls.length > 0 && projectionCalls[0].names.includes("contextPressure") && projectionCalls[0].names.includes("modelSelection") && projectionCalls[0].id === worker
			&& snap.rows.length === 1 && snap.rows[0].policySource === "model-policy" && snap.rows[0].T === 217600 && snap.rows[0].A === 190400 && snap.rows[0].above === true
			&& msg.includes("r=0.8") && msg.includes("H=16384") && msg.includes("T=217600"));
}

// ---------------------------------------------------------------------------
// 22) Step 3b: status full/compact readings + mode marks + help
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwstat-home"), now: () => 1_800_500_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cws-boss", worker = "cws-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwstat", teamRoot: dir("cwstat-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const full = await runStatus({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwstat" }, caller: boss, agents: host.agents });
	const fullText = formatStatusResult(full);
	const compact = await runStatus({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwstat", view: "compact", limit: 50 }, caller: boss, agents: host.agents });
	const compactText = formatStatusResult(compact);
	const helpText = v2HelpText();
	rt.contextWatcher.dispose();
	check("v2-context-watch-status: status full 显示 handoff-alert 预警配置、scope 活动会话 tokens/W/percent（73.5%）/阈值 70%/A=190400/T=239232/越线（档位 1）/已提醒 1 次；compact 含 mode 行（handoff-alert threshold=70% roles=worker）与 water 行（tokens=200000/272000 percent=73.5% state=above tier=1 reminders=1）；help 更新为 3b 并含 set-context-watch/上下文换班预警口径",
		full.ok === true && fullText.includes("contextMode=handoff-alert") && fullText.includes("上下文水位（handoff-alert 预警）：阈值 70%") && fullText.includes("范围 worker")
			&& fullText.includes("200000/272000 tokens（73.5%）") && fullText.includes("A=190400") && fullText.includes("T=239232") && fullText.includes("越线（档位 1）") && fullText.includes("已提醒 1 次")
			&& fullText.includes("自动换人关闭")
			&& compact.ok === true && compactText.includes("cwstat/mode: handoff-alert threshold=70% roles=worker")
			&& compactText.includes("cwstat/water:worker") && compactText.includes("cws-worker") && compactText.includes("tokens=200000/272000") && compactText.includes("percent=73.5%") && compactText.includes("threshold=70%") && compactText.includes("A=190400") && compactText.includes("T=239232") && compactText.includes("state=above") && compactText.includes("tier=1") && compactText.includes("reminders=1")
			&& helpText.includes("0.10.2（v2 默认启用") && helpText.includes("set-context-watch") && helpText.includes("上下文换班预警（3b") && helpText.includes("contextWatchPollIntervalMs"));
}

// ---------------------------------------------------------------------------
// 23) Step 3b: timer schedule / dispose clears timer and stops ticks
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const scheduled = [];
	const cleared = [];
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwtimer-home"), now: () => 1_800_600_000_000, contextWatchPollIntervalMs: 5000,
		setTimer(fn, ms) { scheduled.push({ fn, ms }); return scheduled.length; },
		clearTimer(id) { cleared.push(id); },
	});
	const boss = "cwt-boss", worker = "cwt-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwtimer", teamRoot: dir("cwtimer-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	host.observe(worker, { contextPressure: { pressureTokens: 100000, contextWindow: 272000 } });
	await rt.contextWatcher.start();
	const timerInfo = scheduled.length === 1 ? { ms: scheduled[0].ms } : null;
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	scheduled[0]?.fn();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const bossAgent = host.live.get(boss);
	const afterTimerTick = bossAgent.followups.length;
	rt.contextWatcher.dispose();
	const afterDispose = { running: rt.contextWatcher.running, cleared: cleared.length };
	await rt.contextWatcher.tick();
	const afterDisposeTick = bossAgent.followups.length;
	const scheduledAfterDispose = scheduled.length;
	check("v2-context-watch-timer-dispose: start() 用注入 setTimer 排一次 5000ms 轮询（timer unref 兼容）；假定时器回调 tick 读取新压力并提醒 1 次并排下一次定时器；dispose() 调 clearTimer、running=false、之后 tick() 不再提醒也不再排新定时器",
		timerInfo !== null && timerInfo.ms === 5000 && afterTimerTick === 1 && afterDispose.running === false && afterDispose.cleared >= 1
			&& afterDisposeTick === 1 && scheduledAfterDispose === 2);
}

// ---------------------------------------------------------------------------
// 24) Step 3b: dispose during ensureLive — pending alert never enqueued / no state resurrection
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const arrived = Promise.withResolvers();
	const gate = Promise.withResolvers();
	let armed = true;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwdispose-home"), now: () => 1_800_700_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwd-boss", worker = "cwd-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	let team = await rt.core.createTeam({ name: "cwdispose", teamRoot: dir("cwdispose-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	const origEnsure = rt.delivery.ensureLive.bind(rt.delivery);
	rt.delivery.ensureLive = async (...args) => {
		if (armed) { armed = false; arrived.resolve(); await gate.promise; }
		return origEnsure(...args);
	};
	const starting = rt.contextWatcher.start();
	await arrived.promise;
	const runningBeforeDispose = rt.contextWatcher.running;
	rt.contextWatcher.dispose();
	gate.resolve();
	await starting;
	const bossAgent = host.live.get(boss);
	const snapAfter = await rt.contextWatcher.describeTeam(team);
	check("v2-context-watch-dispose-race: 提醒等待 coordinator ensureLive 期间 dispose → 放行后不入队（boss followup 0 条）、不写回 alertCount（describeTeam alertCount=0/未越线档位不复活）、running=false；随后 tick() 不再提醒",
		runningBeforeDispose === true && rt.contextWatcher.running === false && bossAgent.followups.length === 0 && snapAfter.rows[0].alertCount === 0 && snapAfter.rows[0].lastAlertAt === null);
}

// ---------------------------------------------------------------------------
// 25) Step 3b: applyV2 starts both watchers in ctx.effect; unload disposes context watch
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const home = dir("apply-3b-home");
	const registered = [];
	const disposers = [];
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const ctx = {
		agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name],
		effect(fn, label) { const dispose = fn(); disposers.push({ label, dispose }); return () => { if (typeof dispose === "function") dispose(); }; },
		tools: { register(definition) { registered.push(definition); return () => {}; } },
		logger: { warn() {} },
	};
	let runtime;
	try {
		runtime = applyV2(ctx);
	} finally {
		if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
	}
	await new Promise((resolve) => setImmediate(resolve));
	const contextDisposer = disposers.find((entry) => typeof entry.label === "string" && entry.label.includes("context-watch"));
	const runningBefore = runtime.contextWatcher?.running === true;
	if (contextDisposer !== undefined && typeof contextDisposer.dispose === "function") contextDisposer.dispose();
	check("v2-context-watch-apply-lifecycle: applyV2 在 ctx.effect 启动上下文水位监控（runtime.contextWatcher.running=true；与 task-watchdog 各自独立 disposer）并在卸载时 dispose（running=false）；工具注册仍为 8 个",
		runtime !== undefined && runtime.contextWatcher !== null && runtime.contextWatcher !== undefined && runningBefore === true
			&& contextDisposer !== undefined && runtime.contextWatcher.running === false && disposers.some((entry) => String(entry.label).includes("task-watchdog")) && registered.length === 8);
}

// ---------------------------------------------------------------------------
// 26) Step 3b: race — role swap / config change while alert awaits ensureLive
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwrace-home"), now: () => 1_800_800_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwx-boss", worker = "cwx-worker", worker2 = "cwx-worker2";
	for (const id of [boss, worker, worker2]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 100000, contextWindow: 272000 } });
	host.observe(worker2, { contextPressure: { pressureTokens: 100000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwrace", teamRoot: dir("cwrace-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const origEnsure = rt.delivery.ensureLive.bind(rt.delivery);
	let gate = null;
	let onArrive = null;
	let armed = false;
	rt.delivery.ensureLive = async (...args) => {
		if (armed) { armed = false; onArrive(); await gate.promise; }
		return origEnsure(...args);
	};
	// Phase A: pressure rises; while ensureLive is paused the role is swapped to a low-pressure session.
	host.observe(worker, { contextPressure: { pressureTokens: 200000, contextWindow: 272000 } });
	const arrivedA = Promise.withResolvers(); const gateA = Promise.withResolvers();
	gate = gateA; onArrive = () => arrivedA.resolve(); armed = true;
	const tickA = rt.contextWatcher.tick();
	await arrivedA.promise;
	const swapA = await rt.core.setRole(team.id, "worker", worker2, boss);
	gateA.resolve();
	await tickA;
	const afterA = bossAgent.followups.length;
	team = await rt.core.getTeam(team.id);
	const snapA = await rt.contextWatcher.describeTeam(team);
	// Phase B: worker2 rises; while ensureLive is paused the contextWatch config changes (70 -> 65).
	host.observe(worker2, { contextPressure: { pressureTokens: 210000, contextWindow: 272000 } });
	const arrivedB = Promise.withResolvers(); const gateB = Promise.withResolvers();
	gate = gateB; onArrive = () => arrivedB.resolve(); armed = true;
	const tickB = rt.contextWatcher.tick();
	await arrivedB.promise;
	const cfgB = await runTeamAction({ core: rt.core, contextWatcher: rt.contextWatcher, args: { team: "cwrace", action: "set-context-watch", thresholdPercent: 65 }, caller: boss });
	gateB.resolve();
	await tickB;
	const afterB = bossAgent.followups.length;
	team = await rt.core.getTeam(team.id);
	const snapB = await rt.contextWatcher.describeTeam(team);
	// Next tick under the new config delivers the alert once.
	await rt.contextWatcher.tick();
	const afterB2 = bossAgent.followups.length;
	const msgB2 = bossAgent.followups[0]?.content?.[0]?.text ?? "";
	rt.contextWatcher.dispose();
	check("v2-context-watch-race-role-config: 提醒等待 coordinator ensureLive 期间换人（worker→低水位 worker2）→ 放行后 0 条旧提醒、新现任读数 alertCount=0；再等 ensureLive 期间改阈值 70→65 → 放行后 0 条旧配置提醒（alertCount=0、新阈值 65% 已生效、仍 above）；下一次 tick 按新配置正常提醒 1 次（正文含 预警阈值：65%）",
		swapA?.roles?.find((r) => r.role === "worker")?.current === "cwx-worker2" && afterA === 0 && snapA.rows.length === 1 && snapA.rows[0].sessionId === "cwx-worker2" && snapA.rows[0].alertCount === 0 && snapA.rows[0].above === false
			&& cfgB.ok === true && afterB === 0 && snapB.rows.length === 1 && snapB.rows[0].alertCount === 0 && snapB.rows[0].thresholdPercent === 65 && snapB.rows[0].above === true
			&& afterB2 === 1 && msgB2.includes("预警阈值：65%") && msgB2.includes("第 1 次"));
}

// ---------------------------------------------------------------------------
// 27) Step 3b verifier fix: tier drift during ensureLive must record the DELIVERED tier
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwtier-home"), now: () => 1_800_900_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwt-boss", worker = "cwt-worker", worker2 = "cwt-worker2";
	for (const id of [boss, worker, worker2]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 100000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwtier", teamRoot: dir("cwtier-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const origEnsure = rt.delivery.ensureLive.bind(rt.delivery);
	let gate = null; let onArrive = null; let armed = false;
	rt.delivery.ensureLive = async (...args) => {
		if (armed) { armed = false; onArrive(); await gate.promise; }
		return origEnsure(...args);
	};
	// Phase 1: row.tier=1 at decision time, pressure rises to tier 2 while ensureLive is awaited.
	host.observe(worker, { contextPressure: { pressureTokens: 191000, contextWindow: 272000 } });
	const arr1 = Promise.withResolvers(); const gate1 = Promise.withResolvers();
	gate = gate1; onArrive = () => arr1.resolve(); armed = true;
	const tick1 = rt.contextWatcher.tick();
	await arr1.promise;
	host.observe(worker, { contextPressure: { pressureTokens: 205000, contextWindow: 272000 } });
	gate1.resolve();
	await tick1;
	const m1 = bossAgent.followups[0]?.content?.[0]?.text ?? "";
	const cached1 = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snap1 = await rt.contextWatcher.describeTeam(team);
	await rt.contextWatcher.tick();
	const afterSameTier = bossAgent.followups.length;
	// Phase 2: new incumbent, row.tier=2 at decision time, pressure falls to tier 1 while ensureLive is awaited.
	host.live.set(worker2, makeAgent(worker2, "idle")); host.addRecord(worker2);
	host.observe(worker2, { contextPressure: { pressureTokens: 205000, contextWindow: 272000 } });
	await rt.core.setRole(team.id, "worker", worker2, boss);
	team = await rt.core.getTeam(team.id);
	const arr2 = Promise.withResolvers(); const gate2 = Promise.withResolvers();
	gate = gate2; onArrive = () => arr2.resolve(); armed = true;
	const tick2 = rt.contextWatcher.tick();
	await arr2.promise;
	host.observe(worker2, { contextPressure: { pressureTokens: 191000, contextWindow: 272000 } });
	gate2.resolve();
	await tick2;
	const m2 = bossAgent.followups[1]?.content?.[0]?.text ?? "";
	const cached2 = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snap2 = await rt.contextWatcher.describeTeam(team);
	// Now the true rise to tier 2 must alert (not be swallowed by a wrongly recorded tier 2).
	host.observe(worker2, { contextPressure: { pressureTokens: 205000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const m3 = bossAgent.followups[2]?.content?.[0]?.text ?? "";
	const cached3 = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snap3 = await rt.contextWatcher.describeTeam(team);
	rt.contextWatcher.dispose();
	check("v2-context-watch-tier-drift: ensureLive 等待期间 1→2 档——实际投递第2档（正文「第 2 次」「第 2 档」），collect/readings 记 tier=2、alertCount=1；下一 tick 同压力 205000 不重复报。反向：新现任 row.tier=2 但等待期间降到 1 档——实际发第1档（正文「第 2 次」「第 1 档」），collect/readings 记 tier=1、alertCount=2；随后再升到 2 档必须正常提醒（第3次/第2档，tier=2、alertCount=3）",
		m1.includes("第 1 次") && m1.includes("第 2 档") && cached1?.tier === 2 && cached1?.alertCount === 1 && snap1.rows[0]?.tier === 2 && snap1.rows[0]?.alertCount === 1
			&& afterSameTier === 1
			&& m2.includes("第 2 次") && m2.includes("第 1 档") && cached2?.tier === 1 && cached2?.alertCount === 2 && snap2.rows[0]?.tier === 1 && snap2.rows[0]?.alertCount === 2
			&& m3.includes("第 3 次") && m3.includes("第 2 档") && cached3?.tier === 2 && cached3?.alertCount === 3 && snap3.rows[0]?.tier === 2 && snap3.rows[0]?.alertCount === 3 && bossAgent.followups.length === 3);
}

// ---------------------------------------------------------------------------
// 28) Step 3b verifier fix: no-reading must not reset the dedup tier; cold/invalid likewise
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwnoread-home"), now: () => 1_801_000_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwn-boss", worker = "cwn-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 204000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwnoread", teamRoot: dir("cwnoread-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const m1 = bossAgent.followups[0]?.content?.[0]?.text ?? "";
	const cacheAfterFirst = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	// No reading (failed turn exposes only surfaceTokens) while the real pressure is unchanged.
	host.observe(worker, { contextPressure: { surfaceTokens: 0 } });
	await rt.contextWatcher.tick();
	const afterNoRead = bossAgent.followups.length;
	const cacheNoRead = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snapNoRead = await rt.contextWatcher.describeTeam(team);
	// Same pressure becomes readable again: must NOT re-alert tier 1.
	host.observe(worker, { contextPressure: { pressureTokens: 204000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const afterRestore = bossAgent.followups.length;
	const cacheRestore = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snapRestore = await rt.contextWatcher.describeTeam(team);
	// Cold -> live again with the same pressure: also no duplicate.
	host.live.delete(worker);
	await rt.contextWatcher.tick();
	const afterCold = bossAgent.followups.length;
	const snapCold = await rt.contextWatcher.describeTeam(team);
	host.live.set(worker, makeAgent(worker, "idle"));
	await rt.contextWatcher.tick();
	const afterLiveAgain = bossAgent.followups.length;
	// Invalid window while the pressure is unchanged: no alert and no tier reset.
	host.observe(worker, { contextPressure: { pressureTokens: 204000, contextWindow: 100000 } });
	await rt.contextWatcher.tick();
	const afterInvalid = bossAgent.followups.length;
	const snapInvalid = await rt.contextWatcher.describeTeam(team);
	host.observe(worker, { contextPressure: { pressureTokens: 204000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const afterValidAgain = bossAgent.followups.length;
	const cacheFinal = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	rt.contextWatcher.dispose();
	check("v2-context-watch-no-reading-keeps-tier: 204000（tier=2：1+floor(13600/13600)）越线提醒1次后 → 仅 {surfaceTokens} 无读数 tick：不提醒、不把无读数当回落（cached tier 保持2、alertCount=1）→ 恢复到同值 204000：不重复提醒（boss 仍1条、tier=2）；冷→再活动同值不重复；窗口非法（W=100000）→不提醒且 tier 不重置（仍2、配置不合法），恢复有效窗口同值 → 仍不重复提醒",
		m1.includes("第 1 次") && bossAgent.followups.length === 1 && cacheAfterFirst?.tier === 2 && cacheAfterFirst?.alertCount === 1
			&& afterNoRead === 1 && cacheNoRead?.tier === 2 && cacheNoRead?.available === false && cacheNoRead?.alertCount === 1 && snapNoRead.rows[0]?.available === false && snapNoRead.rows[0]?.alertCount === 1
			&& afterRestore === 1 && cacheRestore?.tier === 2 && cacheRestore?.above === true && snapRestore.rows[0]?.alertCount === 1 && snapRestore.rows[0]?.tier === 2
			&& afterCold === 1 && snapCold.rows.length === 0 && JSON.stringify(snapCold.coldRoles) === JSON.stringify(["worker"])
			&& afterLiveAgain === 1
			&& afterInvalid === 1 && snapInvalid.rows[0]?.valid === false && snapInvalid.rows[0]?.invalidReason === "invalid-threshold" && snapInvalid.rows[0]?.alertCount === 1
			&& afterValidAgain === 1 && cacheFinal?.tier === 2 && cacheFinal?.alertCount === 1);
}

// ---------------------------------------------------------------------------
// 29) Step 3b verifier fix: stale pressure-dropped during ensureLive adopts the final reading/tier
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("cwdip-home"), now: () => 1_801_100_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
	const boss = "cwdip-boss", worker = "cwdip-worker";
	for (const id of [boss, worker]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.observe(worker, { contextPressure: { pressureTokens: 191000, contextWindow: 272000 } });
	let team = await rt.core.createTeam({ name: "cwdip", teamRoot: dir("cwdip-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker"] } }, boss);
	await rt.core.addRole(team.id, "worker", boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	team = await rt.core.getTeam(team.id);
	await rt.contextWatcher.start();
	const bossAgent = host.live.get(boss);
	const m1 = bossAgent.followups[0]?.content?.[0]?.text ?? "";
	const cache1 = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const origEnsure = rt.delivery.ensureLive.bind(rt.delivery);
	let gate = null; let onArrive = null; let armed = false;
	rt.delivery.ensureLive = async (...args) => {
		if (armed) { armed = false; onArrive(); await gate.promise; }
		return origEnsure(...args);
	};
	// State is tier 1 (191000). Next decision read sees tier 2 (204000); while
	// ensureLive is awaited the pressure really drops to 100 (below A, tier 0).
	host.observe(worker, { contextPressure: { pressureTokens: 204000, contextWindow: 272000 } });
	const arrived = Promise.withResolvers(); const gateP = Promise.withResolvers();
	gate = gateP; onArrive = () => arrived.resolve(); armed = true;
	const tickP = rt.contextWatcher.tick();
	await arrived.promise;
	host.observe(worker, { contextPressure: { pressureTokens: 100, contextWindow: 272000 } });
	gateP.resolve();
	await tickP;
	const bossFollowupsAfterStale = bossAgent.followups.length;
	const cacheStale = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snapStale = await rt.contextWatcher.describeTeam(team);
	// A genuine re-crossing at 191000 must alert again (not be swallowed by tier 2 cached from the stale 204000 read).
	host.observe(worker, { contextPressure: { pressureTokens: 191000, contextWindow: 272000 } });
	await rt.contextWatcher.tick();
	const m2 = bossAgent.followups[1]?.content?.[0]?.text ?? "";
	const cache2 = rt.contextWatcher.readingsFor(team.id).find((entry) => entry.role === "worker");
	const snap2 = await rt.contextWatcher.describeTeam(team);
	rt.contextWatcher.dispose();
	check("v2-context-watch-dip-adopts-final: 已发1档（191000）→ 决策读2档（204000）→ ensureLive 等待期间压力实际回落到 100（低于 A）→ 放行后旧提醒取消（boss 仍1条），stale pressure-dropped 采纳最终读数：cached pressure=100/tier=0/alertCount=1、describeTeam above=false/alertCount=1；之后真正重新越线 191000（tier=1）能再次提醒（boss 第2条、「第 2 次」「第 1 档」、tier=1/alertCount=2）",
		m1.includes("第 1 次") && cache1?.tier === 1 && bossFollowupsAfterStale === 1
			&& cacheStale?.pressureTokens === 100 && cacheStale?.tier === 0 && cacheStale?.alertCount === 1 && cacheStale?.above === false
			&& snapStale.rows[0]?.above === false && snapStale.rows[0]?.alertCount === 1
			&& m2.includes("第 2 次") && m2.includes("第 1 档") && cache2?.tier === 1 && cache2?.alertCount === 2 && snap2.rows[0]?.tier === 1 && snap2.rows[0]?.alertCount === 2 && bossAgent.followups.length === 2);
}


// ---------------------------------------------------------------------------
// 26) userQuestions agent binding at the plugin tool boundary (phone / team
//     create / team delete): request.agent is the exact live root Agent from
//     runtime.agents.get(callerId), not a mere exec.agent wrapper.
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-ub-caller", target = "s-ub-target";
	const registryCaller = makeAgent(caller, "idle");
	host.live.set(caller, registryCaller); host.addRecord(caller);
	host.live.set(target, makeAgent(target, "idle")); host.addRecord(target);
	// exec.agent is a DIFFERENT object with the same id: the plugin must pass the registry instance.
	const execAgentWrapper = { id: caller, status: "idle", session: registryCaller.session };
	const exec = { agent: execAgentWrapper, signal: undefined };
	const asks = [];
	let responder = null;
	host.services.userQuestions = { ask: async (request) => { asks.push(request); return responder(request); } };
	const definitions = buildV2ToolDefinitions(rt);
	const def = (name) => definitions.find((entry) => entry.name === name).definition;
	const formAnswer = (request) => ({ answers: request.questions.map((q) => q.id === "team-agency-v2-create-name" ? { id: q.id, selected: [], custom: "ub-create" } : q.id === "team-agency-v2-create-root" ? { id: q.id, selected: [], custom: dir("ub-root") } : { id: q.id, selected: ["compact"] }) });
	// team create form
	responder = formAnswer;
	const createdText = await def("team_agency_team").execute({ action: "create", team: "ub-suggested", teamRoot: dir("ub-suggested-root") }, exec);
	const createAsk = asks.at(-1);
	const createdTeam = (await rt.core.listTeams()).find((team) => team.name === "ub-create");
	// team delete confirmation
	responder = (request) => ({ answers: [{ id: request.questions[0].id, selected: ["确认删除"] }] });
	const deleteText = await def("team_agency_team").execute({ action: "delete", team: "ub-create" }, exec);
	const deleteAsk = asks.at(-1);
	const deletedGone = (await rt.core.getTeam(createdTeam?.id)) === null;
	// phone authorization (target live; no grant -> dialog)
	responder = (request) => ({ answers: [{ id: request.questions[0].id, selected: ["允许"] }] });
	const phoneText = await def("team_agency_phone").execute({ sessionId: target, message: "ub phone" }, exec);
	const phoneAsk = asks.at(-1);
	check("v2-userquestions-agent-binding: plugin 工具层三处对话框（team create 建队表单 / team delete 确认 / phone 授权）都把 request.agent 绑定为 runtime.agents.get(callerId) 返回的精确 live root Agent（=== registry 实例，且不等于仅有同 id 的 exec.agent 包装对象）；create 成功建队、delete 成功删队、phone 成功投递；ask 次数 3",
		typeof createdText === "string" && createdText.includes("建队成功") && createdTeam !== undefined && createdTeam.roles.find((r) => r.role === "coordinator").current === caller
			&& typeof deleteText === "string" && deleteText.includes("已删除团队") && deletedGone === true
			&& typeof phoneText === "string" && phoneText.includes("已投递 1") && host.live.get(target).followups.length === 1
			&& asks.length === 3 && createAsk?.agent === registryCaller && deleteAsk?.agent === registryCaller && phoneAsk?.agent === registryCaller
			&& asks.every((request) => request.agent !== execAgentWrapper && request.agent !== undefined && request.agent !== host.live.get(target))
			&& createAsk.questions.length === 3 && deleteAsk.questions[0]?.id === "team-agency-v2-team-delete" && Array.isArray(phoneAsk.questions[0]?.options));
}

// ---------------------------------------------------------------------------
// 27) userQuestions agent unavailable -> neutral-ask fallback; simulated real
//     host global answerer missing (NO_PROVIDER) => clear denial, zero action.
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-ua-caller"; // deliberately NOT in host.live registry
	host.addRecord(caller);
	const target = "s-ua-target";
	host.live.set(target, makeAgent(target, "idle")); host.addRecord(target);
	const team = await rt.core.createTeam({ name: "ua-team", teamRoot: dir("ua-root") }, caller);
	let globalAsks = 0;
	let agentScopedAsks = 0;
	host.services.userQuestions = { ask: async (request) => {
		if (request.agent === undefined) {
			globalAsks += 1;
			const error = new Error("no user-questions answerer accepted the request");
			error.code = "NO_PROVIDER";
			throw error;
		}
		agentScopedAsks += 1;
		return { answers: [] };
	} };
	const definitions = buildV2ToolDefinitions(rt);
	const def = (name) => definitions.find((entry) => entry.name === name).definition;
	const exec = { agent: { id: caller, status: "idle" }, signal: undefined };
	const phoneText = await def("team_agency_phone").execute({ sessionId: target, message: "no caller agent" }, exec);
	const createText = await def("team_agency_team").execute({ action: "create", team: "ua-new", teamRoot: dir("ua-new-root") }, exec);
	const deleteText = await def("team_agency_team").execute({ action: "delete", team: "ua-team" }, exec);
	const teamsAfter = await rt.core.listTeams();
	check("v2-userquestions-agent-unavailable-fallback: caller 非 live（agents.get 取不到）→ 三处保持原中性 ask（request.agent===undefined，无 agent scope）；模拟真实宿主全局无人应答（NO_PROVIDER）→ phone 拒绝（文本含 auth-denied）且目标 0 投递、建队拒绝（confirmation-denied）且 ua-new 未创建、删队拒绝（confirmation-denied）且团队仍在；ask 全走中性路径 3 次、无 agent-scoped 请求、不崩溃不误执行",
		globalAsks === 3 && agentScopedAsks === 0
			&& phoneText.includes("auth-denied") && host.live.get(target).followups.length === 0
			&& createText.includes("confirmation-denied") && !teamsAfter.some((entry) => entry.name === "ua-new")
			&& deleteText.includes("confirmation-denied") && (await rt.core.getTeam(team.id)) !== null);
}

// ---------------------------------------------------------------------------
// 28) t-187 follow-up: single-question answers must be EXACTLY one item
//     (duplicate/conflicting/unknown/mixed rejected with zero action); phone
//     authorization text names the target session (not "本会话" = sender UI).
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const rt = makeRuntime(host);
	const caller = "s-sa-caller";
	const callerAgent = makeAgent(caller, "idle"); host.live.set(caller, callerAgent); host.addRecord(caller);
	const coldTarget = "s-sa-cold"; host.addRecord(coldTarget); host.observe(coldTarget);
	const liveTarget = "s-sa-live"; host.live.set(liveTarget, makeAgent(liveTarget, "idle")); host.addRecord(liveTarget);
	const phoneId = "phone-auth";
	const phoneDenied = (answers) => parsePhoneAnswer({ answers }).kind === "denied";
	const deleteNotConfirmed = (answers) => parseTeamDeleteAnswer({ answers }).confirmed === false;
	const directOk = phoneDenied([{ id: phoneId, selected: ["始终允许"] }, { id: phoneId, selected: ["拒绝"] }])
		&& phoneDenied([{ id: phoneId, selected: ["允许"] }, { id: phoneId, selected: ["允许"] }])
		&& phoneDenied([{ id: phoneId, selected: ["允许"] }, { id: "other", selected: ["允许"] }])
		&& phoneDenied([{ id: phoneId, selected: ["拒绝"] }, { id: "other", selected: [] }])
		&& phoneDenied([{ id: "other", selected: ["允许"] }])
		&& parsePhoneAnswer({ answers: null }).kind === "denied"
		&& parsePhoneAnswer({ answers: [{ id: phoneId, selected: ["允许"] }] }).kind === "allow"
		&& parsePhoneAnswer({ answers: [{ id: phoneId, selected: ["接收"] }] }).kind === "allow"
		&& deleteNotConfirmed([{ id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }, { id: TEAM_DELETE_DIALOG_ID, selected: ["取消"] }])
		&& deleteNotConfirmed([{ id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }, { id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }])
		&& deleteNotConfirmed([{ id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }, { id: "other-question", selected: ["确认删除"] }])
		&& deleteNotConfirmed([{ id: "other-question", selected: ["确认删除"] }])
		&& deleteNotConfirmed([{ id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }, { id: "other-question", selected: [] }])
		&& parseTeamDeleteAnswer({ answers: [{ id: TEAM_DELETE_DIALOG_ID, selected: ["确认删除"] }] }).confirmed === true;
	// End-to-end phone: duplicate conflicting answer (always-allow then deny) for a cold target.
	const phoneCalls = [];
	host.services.userQuestions = { ask: async (request) => {
		phoneCalls.push(request);
		return { answers: [
			{ id: request.questions[0].id, selected: ["始终允许"] },
			{ id: request.questions[0].id, selected: ["拒绝"] },
		] };
	} };
	const dupPhone = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: coldTarget, message: "dup always+deny" }, sender: caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const coldWoken = host.live.get(coldTarget) !== undefined;
	const coldResumes = host.resumeCalls.filter((call) => call.resumeSessionId === coldTarget).length;
	const authAfterDup = await rt.authStore.checkAuthorization(caller, coldTarget);
	const askQ = phoneCalls[0]?.questions?.[0];
	const alwaysOption = (askQ?.options ?? []).find((option) => option.label === "始终允许");
	const phoneToolDesc = buildV2ToolDefinitions(rt).find((entry) => entry.name === "team_agency_phone")?.definition?.description ?? "";
	// duplicate same allow twice on a live target -> denied, zero delivery
	host.services.userQuestions = { ask: async (request) => ({ answers: [
		{ id: request.questions[0].id, selected: ["允许"] },
		{ id: request.questions[0].id, selected: ["允许"] },
	] }) };
	const dupSame = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: liveTarget, message: "dup allow allow" }, sender: caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	// mixed unknown extra with allow -> denied, zero delivery
	host.services.userQuestions = { ask: async (request) => ({ answers: [
		{ id: request.questions[0].id, selected: ["允许"] },
		{ id: "extra-question", selected: ["允许"] },
	] }) };
	const mixedPhone = await runPhone({ authStore: rt.authStore, delivery: rt.delivery, args: { sessionId: liveTarget, message: "mixed extra" }, sender: caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const liveFollowups = host.live.get(liveTarget).followups.length;
	// Delete: duplicate conflicting answer / mixed unknown extra -> confirmation-denied, team remains.
	const team = await rt.core.createTeam({ name: "sa-delete", teamRoot: dir("sa-delete-root") }, caller);
	const deleteCalls = [];
	host.services.userQuestions = { ask: async (request) => {
		deleteCalls.push(request);
		return { answers: [
			{ id: request.questions[0].id, selected: ["确认删除"] },
			{ id: request.questions[0].id, selected: ["取消"] },
		] };
	} };
	const dupDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "sa-delete" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	host.services.userQuestions = { ask: async (request) => ({ answers: [
		{ id: request.questions[0].id, selected: ["确认删除"] },
		{ id: "other-question", selected: ["确认删除"] },
	] }) };
	const mixedDelete = await runTeamAction({ core: rt.core, args: { action: "delete", team: "sa-delete" }, caller, agent: callerAgent, userQuestions: host.services.userQuestions });
	const teamStill = await rt.core.getTeam(team.id);
		check("v2-userquestions-single-answer-strict: 单问严格解析——phone duplicate（始终允许+拒绝 / 允许+允许）/unknown/mixed extra → denied；端到端 phone 矛盾答卷 auth-denied：不写 grant（仍 unauthorized）、冷目标未唤醒未 resume、0 投递；live 目标的重复允许与混入未知项亦 auth-denied 0 投递；delete duplicate（确认删除+取消 / 确认删除+确认删除）/unknown/mixed extra → confirmation-denied、登记仍在零删除；合法单项仍 allow/confirmed；phone 授权文案/选项/工具描述明确「发送方会话 → 目标会话」（含目标 id、称目标会话、全篇无“本会话/接收方弹框/冷目标先 resume”）",
		directOk
			&& dupPhone.ok === false && dupPhone.results[0]?.reason === "auth-denied" && coldWoken === false && coldResumes === 0 && authAfterDup?.allowed === false
			&& dupSame.ok === false && dupSame.results[0]?.reason === "auth-denied"
			&& mixedPhone.ok === false && mixedPhone.results[0]?.reason === "auth-denied" && liveFollowups === 0
			&& dupDelete.ok === false && dupDelete.error?.code === "confirmation-denied" && mixedDelete.ok === false && mixedDelete.error?.code === "confirmation-denied" && teamStill !== null
			&& deleteCalls[0]?.agent === callerAgent
			&& askQ?.question?.includes(`发送方会话 ${caller}`) && askQ?.question?.includes(`目标会话 ${coldTarget}`)
			&& askQ?.detail?.includes("目标会话") && askQ?.detail?.includes(coldTarget)
			&& !askQ?.question?.includes("本会话") && !askQ?.detail?.includes("本会话")
			&& alwaysOption?.description?.includes("目标会话") && !alwaysOption?.description?.includes("本会话") && !alwaysOption?.description?.includes("发给你")
			&& phoneToolDesc.includes("发送方/调用方会话") && phoneToolDesc.includes("冷目标只在授权通过后")
			&& !phoneToolDesc.includes("向接收方弹四选项") && !phoneToolDesc.includes("冷目标先 resume 再由接收方"));
}

// ---------------------------------------------------------------------------
// 29) t-5: send rate limit default 10 points/60s; broadcast role:"*" costs a
//     fixed 3 points per call (all-or-nothing, no per-target charge).
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_700_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("rl10-home"), now: () => clock,
	});
	const boss = "rl10-boss", worker = "rl10-worker", helper = "rl10-helper", cold = "rl10-cold";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.addRecord(cold);
	host.observe(cold);
	const team = await rt.core.createTeam({ name: "rl10", teamRoot: dir("rl10-root") }, boss);
	for (const role of ["worker", "helper", "cold"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	await rt.core.setRole(team.id, "cold", cold, boss);
	const send = (sender, args) => runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "rl10", ...args }, sender });
	const count = (id) => host.live.get(id)?.followups.length ?? 0;
	const rem = () => rt.rateLimiter.remaining(boss);
	const defaultOk = rt.rateLimiter.limit === 10 && rt.rateLimiter.windowMs === 60_000;
	const b1 = await send(boss, { role: "*", message: "b1" });
	const remAfterB1 = rem();
	const b2 = await send(boss, { role: "*", message: "b2" });
	const remAfterB2 = rem();
	const b3 = await send(boss, { role: "*", message: "b3" });
	const remAfterB3 = rem();
	const w3 = count(worker), h3 = count(helper), c3 = count(cold), resumes3 = host.resumeCalls.length;
	const b4 = await send(boss, { role: "*", message: "b4" });
	const noWakeB4 = count(worker) === w3 && count(helper) === h3 && count(cold) === c3 && host.resumeCalls.length === resumes3;
	const remAfterB4 = rem();
	const s1 = await send(boss, { role: "worker", message: "s1" });
	const remAfterS1 = rem();
	const w4 = count(worker), h4 = count(helper);
	const m1 = await send(boss, { roles: ["worker", "helper"], message: "m1" });
	const mRefused = m1.ok === false && m1.delivered === 0 && m1.refused === 2 && m1.results.length === 2 && m1.results.every((r) => r.status === "refused" && r.reason === "rate-limited");
	const noWakeM1 = count(worker) === w4 && count(helper) === h4;
	const b0 = count(boss);
	const wSend = await send(worker, { role: "coordinator", message: "from worker" });
	clock += 60_001;
	const remAfterWindow = rem();
	const bAfterWindow = await send(boss, { role: "*", message: "b-window" });
	const remAfterWindowB = rem();
	check("v2-send-rate-limit-broadcast-default: send 限速默认 10 点/60s（不传 sendRateLimit 时 limit===10、windowMs===60000）；广播 role:\"*\" 一次固定扣 3 点且不逐目标扣——三次广播 rem 10→7→4→1 均 delivered 3（worker/helper/冷目标 cold；冷目标仅首次广播 resume 1 次）；剩余 1<3 第四次广播整次拒绝（顶层 rate-limited、results 空、零投递零唤醒、配额仍 1）；剩余 1 点单目标 send 仍可扣 1 成功（rem 0），随后 roles[] 逐目标各扣 1 均 refused rate-limited（不部分发）；per-sender 独立（worker 配额另计）；窗口滚过后 rem 恢复 10，广播再扣 3→7 并 delivered 3",
		defaultOk === true
			&& b1.ok === true && b1.delivered === 3 && b1.refused === 0 && remAfterB1 === 7
			&& host.resumeCalls.length === 1
			&& b2.ok === true && b2.delivered === 3 && remAfterB2 === 4
			&& b3.ok === true && b3.delivered === 3 && remAfterB3 === 1
			&& w3 === 3 && h3 === 3 && c3 === 3 && resumes3 === 1
			&& b4.ok === false && b4.error?.code === "rate-limited" && Array.isArray(b4.results) && b4.results.length === 0
			&& String(b4.error?.message ?? "").includes("整次广播拒绝") && remAfterB4 === 1 && noWakeB4 === true
			&& s1.ok === true && s1.delivered === 1 && remAfterS1 === 0
			&& mRefused === true && noWakeM1 === true
			&& wSend.ok === true && wSend.delivered === 1 && count(boss) === b0 + 1
			&& remAfterWindow === 10 && bAfterWindow.ok === true && bAfterWindow.delivered === 3 && remAfterWindowB === 7);
}

// ---------------------------------------------------------------------------
// 30) t-5: configurable limit/window; broadcast needs exactly 3 remaining
//     (rem 3 succeeds once, rem 2/1 reject the whole call with no wake).
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	let clock = 1_800_800_000_000;
	const rt = createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: (name) => host.services[name] },
		home: dir("rl7-home"), now: () => clock, sendRateLimit: { limit: 7, windowMs: 60_000 },
	});
	const boss = "rl7-boss", worker = "rl7-worker", helper = "rl7-helper", cold = "rl7-cold";
	for (const id of [boss, worker, helper]) { host.live.set(id, makeAgent(id, "idle")); host.addRecord(id); }
	host.addRecord(cold);
	host.observe(cold);
	const team = await rt.core.createTeam({ name: "rl7", teamRoot: dir("rl7-root") }, boss);
	for (const role of ["worker", "helper", "cold"]) await rt.core.addRole(team.id, role, boss);
	await rt.core.setRole(team.id, "worker", worker, boss);
	await rt.core.setRole(team.id, "helper", helper, boss);
	await rt.core.setRole(team.id, "cold", cold, boss);
	const send = (args) => runSend({ core: rt.core, delivery: rt.delivery, rateLimiter: rt.rateLimiter, blockStore: rt.blockStore, taskStore: rt.taskStore, args: { team: "rl7", ...args }, sender: boss });
	const count = (id) => host.live.get(id)?.followups.length ?? 0;
	const rem = () => rt.rateLimiter.remaining(boss);
	const cfgOk = rt.rateLimiter.limit === 7 && rt.rateLimiter.windowMs === 60_000;
	for (let i = 0; i < 4; i += 1) await send({ role: "worker", message: `s${i}` });
	const rem3 = rem();
	const w3 = count(worker), h3 = count(helper), resumes3 = host.resumeCalls.length;
	const bAt3 = await send({ role: "*", message: "b-at-3" });
	const rem0 = rem();
	const wAfterB3 = count(worker), hAfterB3 = count(helper), cAfterB3 = count(cold), resumesAfterB3 = host.resumeCalls.length;
	const bAt0 = await send({ role: "*", message: "b-at-0" });
	const remAfterB0 = rem();
	clock += 60_001;
	const remReset = rem();
	for (let i = 0; i < 5; i += 1) await send({ role: "worker", message: `t${i}` });
	const rem2 = rem();
	const wT = count(worker), hT = count(helper), cT = count(cold), resumesT = host.resumeCalls.length;
	const bAt2 = await send({ role: "*", message: "b-at-2" });
	const remAfterB2 = rem();
	const noWakeB2 = count(worker) === wT && count(helper) === hT && count(cold) === cT && host.resumeCalls.length === resumesT;
	const singleAfter = await send({ role: "worker", message: "after-b2" });
	const remAfterSingle = rem();
	const bAt1 = await send({ role: "*", message: "b-at-1" });
	const remAfterB1 = rem();
	check("v2-send-rate-limit-broadcast-config: 配置覆盖生效（sendRateLimit {limit:7, windowMs:60000} → limit===7）；4 次单目标各扣 1（rem 7→3）后广播一次性扣 3 成功（delivered 3，冷目标 resume 1 次；rem 0），再广播（rem 0<3）整次拒绝；窗口滚过后 rem 7，5 次单目标扣至 rem 2，广播（剩 2<3）整次拒绝（顶层 rate-limited、results 空、零投递零唤醒、配额仍 2）；随后单目标仍可扣 1（rem 1），此时广播（剩 1<3）再拒（rem 仍 1）",
		cfgOk === true && rem3 === 3
			&& bAt3.ok === true && bAt3.delivered === 3 && bAt3.refused === 0 && rem0 === 0
			&& wAfterB3 === w3 + 1 && hAfterB3 === h3 + 1 && cAfterB3 === 1 && resumesAfterB3 === resumes3 + 1
			&& bAt0.ok === false && bAt0.error?.code === "rate-limited" && Array.isArray(bAt0.results) && bAt0.results.length === 0 && remAfterB0 === 0
			&& remReset === 7 && rem2 === 2
			&& bAt2.ok === false && bAt2.error?.code === "rate-limited" && Array.isArray(bAt2.results) && bAt2.results.length === 0 && noWakeB2 === true && remAfterB2 === 2
			&& singleAfter.ok === true && singleAfter.delivered === 1 && remAfterSingle === 1
			&& bAt1.ok === false && bAt1.error?.code === "rate-limited" && remAfterB1 === 1);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nV2 TOOLS TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) {
	for (const f of failed) console.log("FAIL:", f.label);
	process.exitCode = 1;
}
