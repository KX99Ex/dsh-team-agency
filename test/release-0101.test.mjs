// t-171 (dsh-team-agency 0.10.1) regression suite.
// Same file is runnable on the 0.10.0 baseline (red) and on the fix (green):
// it imports only modules/exports that already existed in 0.10.0 and asserts
// the new behaviour through the real tool/pure surfaces.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSummonAction, formatSummonResult } from "../lib/summon-tools.js";
import { registerRosterTool } from "../lib/team-registration.js";
import { applyTeamUpsert } from "../lib/roster-write.js";
import { DEFAULT_POLICY, normalizePolicy } from "../lib/policy-store.js";
import { __testing } from "../lib/index.js";
import { buildPanelPayload } from "../lib/read-surface.js";
import { registerTools } from "../lib/registration.js";
import { helpText } from "../lib/status-compact.js";
import { runRecoverShellAction, formatRecoverShellResult } from "../lib/recover-shell.js";
import { revision } from "../lib/state-io.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
async function safeText(fn) { try { return String(await fn()); } catch (error) { return `ToolArgsError: ${error?.message ?? error}`; } }
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ta-0101-"));
process.on("exit", () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ } });
const WS1 = path.join(ROOT, "ws1");
const WS2 = path.join(ROOT, "ws2");
fs.mkdirSync(WS1, { recursive: true });
fs.mkdirSync(WS2, { recursive: true });
const NOT_DIR = path.join(ROOT, "not-a-dir.txt");
fs.writeFileSync(NOT_DIR, "x", "utf8");

const NOW = 1_800_000_000_000;
const execFor = (id, cwd = WS1) => ({ agent: { id, session: { header: { id, cwd } }, status: "idle" }, signal: new AbortController().signal });

function teamRow(over = {}) {
	return {
		name: "alpha", createdAt: 1000, workspace: WS1, policy: { writer: "coordinator" },
		roles: [
			{ role: "coordinator", current: "session-coord", history: [{ session: "session-coord", from: 1000, until: null }] },
			{ role: "worker-a", current: null, history: [] },
			{ role: "worker-b", current: null, history: [] },
		],
		mode: "sessions", leadSessionId: "",
		alerting: { silentMinutes: 25, nearRatio: 0.8, remindEveryMinutes: 5, muted: false, hiddenMembers: [] },
		...over,
	};
}
function makePolicy(teams) {
	let view = normalizePolicy({ ...DEFAULT_POLICY, teams: JSON.parse(JSON.stringify(teams)) });
	return { get: () => view, peek: () => view, snapshot: () => ({ view, health: "ok", backend: "memory", rev: 1 }), placementLine: () => "存储：进程内存（测试）", transact: async (_rev, mutate) => { const draft = JSON.parse(JSON.stringify(view)); mutate(draft); view = normalizePolicy(draft); return { view }; } };
}
function makeRosterTool({ policy, lifecycle, registry, confirmAnswer = "确认", agents = {}, sessions = ["session-coord", "session-worker-x", "session-self", "session-intruder"], sessionQuery = undefined }) {
	let def = null;
	const sync = { calls: 0 };
	const agentsMap = new Map(Object.entries(agents));
	const ctx = {
		effect(fn) { fn(); },
		tools: { register(d) { def = d; return () => {}; } },
		get(key) {
			if (key === "workspaceRegistry") return registry;
			if (key === "userQuestions") return { ask: async (payload) => ({ answers: [{ id: payload.questions[0].id, selected: [confirmAnswer] }] }) };
			return undefined;
		},
		agents: { get: (id) => agentsMap.get(id) },
		sessionQuery: sessionQuery ?? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: WS1, createdAt: 1 } })) },
		logger: { warn() {} },
	};
	registerRosterTool(ctx, policy, { sweep: async () => ({ lines: [] }) }, { sync: () => { sync.calls += 1; } }, { lifecycle });
	return { def, sync };
}

const README = fs.readFileSync(path.join(REPO, "README.md"), "utf8");

// ---------------------------------------------------------------------------
// A. descriptions / help / send target hint
// ---------------------------------------------------------------------------
{
	const policy = makePolicy([teamRow()]);
	const lifecycle = { listResidents: () => [], resolveResident: () => undefined, assertNotResident(id) { if (id.startsWith("team-agency-resident-")) throw Object.assign(new Error("resident-independent"), { code: "resident-independent" }); } };
	const { def } = makeRosterTool({ policy, lifecycle });
	const description = def.description;
	const props = def.parameters.properties;
	check("t171-A1-roster-description: roster description 顶部写明三条建队路径（/team_session、upsert-team+set-role 普通会话、resident 不可手动 set-role；入队走 summon create(team)/roster assign）",
		description.includes("/team_session") && description.includes("upsert-team") && description.includes("set-role") && description.includes("普通会话")
			&& description.includes("resident-independent") && description.includes("team_agency_summon action=create") && description.includes("action=assign")
			&& description.includes("team_agency_roster action=get") && description.includes("resident-list")
			&& description.includes("policy.writer=any") && description.includes("强制仅该队现任 coordinator"));
	check("t171-A6-roster-params: roster 参数面含 workspace（团队黑板工作区）、name/sessionId/scope/workspaceId/limit/cursor；action 闭集含 assign/unassign/resident-*/workspaces/sessions",
		props.workspace !== undefined && props.workspace.description.includes("绝对路径") && props.workspace.description.includes("team.workspace")
			&& props.name !== undefined && props.sessionId !== undefined && props.scope !== undefined && props.workspaceId !== undefined && props.limit !== undefined && props.cursor !== undefined
			&& def.parameters.properties.action.enum.join(",") === "get,upsert-team,set-role,retire,set-mode,delete,alerting,assign,unassign,resident-list,resident-get,resident-retire,resident-resume,resident-remove,workspaces,sessions");
	const createTeamHelp = helpText("create-team");
	check("t171-A2-help: helpText('create-team') 存在且说明三条建队路径与 resident 不能手动 set-role；send 主题写明寻址串放 targetSessionId/targets 且没有 target 参数；summon 主题写明只有 create；roster 主题含 assign/unassign/resident-*",
		createTeamHelp.includes("topic=create-team") && createTeamHelp.includes("/team_session") && createTeamHelp.includes("upsert-team") && createTeamHelp.includes("set-role")
			&& createTeamHelp.includes("resident-independent") && createTeamHelp.includes("team_agency_summon") && createTeamHelp.includes("action=assign")
			&& createTeamHelp.includes("scope=profile") && createTeamHelp.includes("workspaceId")
			&& createTeamHelp.includes("policy.writer=any") && createTeamHelp.includes("强制仅")
			&& helpText("send").includes("没有 target 参数") && helpText("send").includes("targetSessionId") && helpText("send").includes("targets")
			&& helpText("summon").includes("只有 create") && helpText("summon").includes("team_agency_roster")
			&& helpText("summon").includes("policy.writer=any")
			&& helpText("roster").includes("assign") && helpText("roster").includes("unassign") && helpText("roster").includes("resident-list") && helpText("roster").includes("policy.writer=any")
			&& helpText("recover").includes("有活动代理") && helpText("recover").includes("prepare") && helpText("recover").includes("返回 0 项"));
	// send tool: no `target` parameter; passing target yields a readable hint pointing at targetSessionId/targets
	const tools = {};
	const sendAgent = { id: "session-self", session: { header: { id: "session-self", cwd: WS1 } }, status: "idle" };
	const sendCtx = {
		effect(fn) { fn(); }, tools: { register(d) { tools[d.name] = d; return () => {}; } },
		agents: { get: (id) => id === "session-self" ? sendAgent : undefined }, get: () => undefined, logger: { warn() {} },
	};
	registerTools(sendCtx, makePolicy([]), { start: () => {} }, {}, null);
	const send = tools.team_agency_send;
	const sendDesc = send.description;
	const sendProps = send.parameters.properties;
	let sendOut = "";
	try { sendOut = String(await send.execute({ target: "resident:x", message: "hi" }, { agent: sendAgent, signal: new AbortController().signal })); } catch { sendOut = ""; }
	check("t171-A3-send-target: send 说明与参数写明寻址串（resident:/team:/id:/裸 id）放 targetSessionId 或 targets，没有 target 参数；传 target 报错并提示改用 targetSessionId",
		sendProps.target === undefined && sendDesc.includes("没有 target 参数") && sendDesc.includes("targetSessionId") && sendDesc.includes("targets")
			&& sendProps.targetSessionId.description.includes("resident:<name>") && sendProps.targetSessionId.description.includes("没有 target 参数")
			&& sendProps.targets.description.includes("resident:<name>") && sendProps.targets.items !== undefined
			&& sendOut.includes("没有 target 参数") && sendOut.includes("targetSessionId") && sendOut.includes("targets"));
	// revive description / revive-batch description
	const recoverTools = {};
	const recCtx = {
		effect(fn) { fn(); }, tools: { register(d) { recoverTools[d.name] = d; return () => {}; } },
		agents: { get: () => undefined }, get: () => undefined, logger: { warn() {} },
	};
	// registerRecoveryTools is not exported; build the plugin through apply would be heavy. The README check below covers the wording.
	check("t171-A4-readme-revive: README 写明 revive 只用于现任无活动代理（dead/unloaded）、有活动代理时拒绝、换人走 rotate prepare；revive-batch 0 项说明原因/计数",
		README.includes("revive") && README.includes("无活动代理") && README.includes("dead/unloaded") && README.includes("team_agency_rotate action=prepare") && README.includes("revive-batch") && README.includes("0 项") && README.includes("计数"));
}
// ---------------------------------------------------------------------------
// A6 + B3: roster get params / workspace param
// ---------------------------------------------------------------------------
{
	const policy = makePolicy([teamRow()]);
	const { def } = makeRosterTool({ policy, lifecycle: { listResidents: () => [] } });
	const got = await safeText(() => def.execute({ action: "get" }, execFor("session-coord")));
	check("t171-A6-roster-get-params: roster get 只读、不弹窗，列出每队提醒参数（阈值/接近/间隔/静音/隐藏）",
		got.includes("团队注册表（共 1 个团队）") && got.includes("提醒设置：阈值 25 分钟 · 接近 80% · 间隔 5 分钟 · 静音 否 · 隐藏成员 0 位") && !got.includes("写入失败"));
	// workspace: create with explicit existing dir; update by incumbent; audit line; non-incumbent rejected; invalid dirs rejected
	const p2 = makePolicy([]);
	const { def: wsDef } = makeRosterTool({ policy: p2, lifecycle: { listResidents: () => [] } });
	const created = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: WS2 }, execFor("session-coord", WS1)));
	const teamAfterCreate = p2.get().teams.find((t) => t.name === "ws-team");
	const mirrorAtWs2 = fs.existsSync(path.join(WS2, "team", "ws-team", "roster.md"));
	const updated = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: WS1 }, execFor("session-coord", WS1)));
	const teamAfterUpdate = p2.get().teams.find((t) => t.name === "ws-team");
	const decisionsPath = path.join(WS1, "team", "ws-team", "decisions.md");
	const decisionsText = fs.existsSync(decisionsPath) ? fs.readFileSync(decisionsPath, "utf8") : "";
	const foreign = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: WS2 }, execFor("session-intruder", WS1)));
	const unchanged = p2.get().teams.find((t) => t.name === "ws-team").workspace;
	const missing = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: path.join(ROOT, "missing-dir") }, execFor("session-coord", WS1)));
	const relative = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: "relative/ws" }, execFor("session-coord", WS1)));
	const notDir = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team", workspace: NOT_DIR }, execFor("session-coord", WS1)));
	const idem = await safeText(() => wsDef.execute({ action: "upsert-team", team: "ws-team" }, execFor("session-coord", WS1)));
	check("t171-A6-workspace: upsert-team 可选 workspace（创建显式指定、现任 coordinator 可更新、非现任拒绝、非法/相对/文件路径拒绝且零写入）；更新写 decisions 审计（workspace | caller | old → new）并重写 roster.md；无 workspace 的 upsert 幂等",
		created.includes("已创建团队 ws-team") && created.includes("调用方显式指定") && teamAfterCreate?.workspace === path.resolve(WS2) && mirrorAtWs2
			&& updated.includes("workspace 由") && teamAfterUpdate?.workspace === path.resolve(WS1)
			&& decisionsText.includes("workspace | session-coord |") && decisionsText.includes("→")
			&& foreign.includes("只有现任协调者会话 session-coord 可写") && unchanged === path.resolve(WS1)
			&& missing.includes("workspace 目录不存在或不可读") && relative.includes("绝对路径") && notDir.includes("不是目录")
			&& idem.includes("幂等") && p2.get().teams.find((t) => t.name === "ws-team").workspace === path.resolve(WS1));
}
// ---------------------------------------------------------------------------
// B: set-role resident guidance; assign/unassign; resident guards
// ---------------------------------------------------------------------------
{
	const policy = makePolicy([teamRow()]);
	const lifecycle = {
		listResidents: () => [
			{ id: "team-agency-resident-l1", name: "l1", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin" },
			{ id: "team-agency-resident-l2", name: "l2", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin" },
			{ id: "team-agency-resident-l3", name: "l3", workspaceId: "ws-a", desired: "retired", actual: "offline", owner: "none" },
		],
		resolveResident: (name) => ({ l1: "team-agency-resident-l1", l2: "team-agency-resident-l2", l3: "team-agency-resident-l3" })[name],
		assertNotResident(id) { if (id.startsWith("team-agency-resident-")) throw Object.assign(new Error("resident-independent"), { code: "resident-independent" }); },
		retireResident: async (args) => ({ name: args.name ?? "l1", id: "team-agency-resident-l1", desired: "retired" }),
		removeResident: async () => ({ removed: true }),
	};
	const { def, sync } = makeRosterTool({ policy, lifecycle });
	const setRoleResident = await safeText(() => def.execute({ action: "set-role", team: "alpha", role: "worker-x", session: "team-agency-resident-l1" }, execFor("session-coord")));
	check("t171-B9-set-role-resident: set-role 对 resident 报可读指路（不能手动 set-role；用 team_agency_roster action=assign 或 team_agency_summon action=create team=…；或改用普通会话 id；code: resident-independent），且 roster 未写入",
		setRoleResident.includes("独立 resident") && setRoleResident.includes("不能手动 set-role") && setRoleResident.includes("team_agency_roster action=assign") && setRoleResident.includes("team_agency_summon action=create") && setRoleResident.includes("(code: resident-independent)")
			&& !policy.get().teams[0].roles.some((r) => r.role === "worker-x"));
	// assign resident l1, default role = name
	const assigned = await safeText(() => def.execute({ action: "assign", name: "l1", team: "alpha" }, execFor("session-coord")));
	const l1 = policy.get().teams[0].roles.find((r) => r.role === "l1");
	const rosterText = fs.existsSync(path.join(WS1, "team", "alpha", "roster.md")) ? fs.readFileSync(path.join(WS1, "team", "alpha", "roster.md"), "utf8") : "";
	check("t171-B8-assign-resident: 已有 active resident 经 roster assign 入队（role 默认=name；调用者=现任 coordinator）；写入当前角色+版本史 note、保留 resident 独立身份、不迁移 pairs/信任、同步 sections 与 roster.md",
		assigned.includes("已指派") && assigned.includes("角色 l1 ← team-agency-resident-l1") && l1?.current === "team-agency-resident-l1"
			&& l1.history.some((h) => h.session === "team-agency-resident-l1" && typeof h.note === "string" && h.note.includes("roster assign"))
			&& policy.get().pairs.length === 0 && sync.calls >= 1 && rosterText.includes("l1") && assigned.includes("未迁移 pairs/信任"));
	// assign ordinary session
	const assignedOrd = await safeText(() => def.execute({ action: "assign", session: "session-worker-x", team: "alpha", role: "worker-a" }, execFor("session-coord")));
	const workerA = policy.get().teams[0].roles.find((r) => r.role === "worker-a");
	check("t171-B8-assign-ordinary: assign 也接受已有普通会话（必须显式给 role），写入对应角色现任",
		assignedOrd.includes("已指派") && assignedOrd.includes("普通会话") && workerA?.current === "session-worker-x");
	// role occupied / non-coordinator / inactive / already bound
	const occupied = await safeText(() => def.execute({ action: "assign", name: "l2", team: "alpha", role: "worker-a" }, execFor("session-coord")));
	const foreignAssign = await safeText(() => def.execute({ action: "assign", name: "l2", team: "alpha", role: "worker-b" }, execFor("session-intruder")));
	const inactive = await safeText(() => def.execute({ action: "assign", name: "l3", team: "alpha", role: "worker-b" }, execFor("session-coord")));
	const already = await safeText(() => def.execute({ action: "assign", name: "l1", team: "alpha", role: "worker-b" }, execFor("session-coord")));
	const rolesNow = JSON.stringify(policy.get().teams[0].roles.map((r) => [r.role, r.current]));
	check("t171-B8-assign-guards: assign 遇 role 非空缺拒绝、非现任 coordinator 拒绝、desired!=active 的 resident 拒绝、resident 已绑别处拒绝并明确指向先 unassign；全部零写入",
		occupied.includes("非空缺") && occupied.includes("现任 session-worker-x")
			&& foreignAssign.includes("只允许该队现任 coordinator 会话 session-coord") && foreignAssign.includes("policy.writer=any")
			&& inactive.includes("只有 active resident") && inactive.includes("resident-resume")
			&& already.includes("已绑定团队 alpha 的角色 l1") && already.includes("action=unassign")
			&& rolesNow === JSON.stringify([["coordinator", "session-coord"], ["worker-a", "session-worker-x"], ["worker-b", null], ["l1", "team-agency-resident-l1"]]));
	// unassign resident (clears current, closes tenure, keeps resident/session)
	const unassigned = await safeText(() => def.execute({ action: "unassign", name: "l1", team: "alpha" }, execFor("session-coord")));
	const l1After = policy.get().teams[0].roles.find((r) => r.role === "l1");
	const l1History = l1After?.history?.[0];
	check("t171-B8-unassign: unassign 清现任（vacant）并关闭版本史 until；不动 session/resident 本身、不迁移 pairs/信任；之后该 resident 可再 assign 到其它空缺角色",
		unassigned.includes("已解绑") && unassigned.includes("vacant") && l1After?.current === null && typeof l1History?.until === "number"
			&& lifecycle.listResidents().some((r) => r.name === "l1") && policy.get().pairs.length === 0);
	const reassign = await safeText(() => def.execute({ action: "assign", name: "l1", team: "alpha", role: "worker-b" }, execFor("session-coord")));
	check("t171-B8-reassign: 解绑后 resident 可入另一个空缺角色；然后 resident-remove 仍被拒绝并指路先 unassign/retire 角色",
		reassign.includes("已指派") && policy.get().teams[0].roles.find((r) => r.role === "worker-b")?.current === "team-agency-resident-l1"
			&& (await safeText(() => def.execute({ action: "resident-remove", name: "l1" }, execFor("session-coord")))).includes("still-member")
			&& policy.get().teams[0].roles.find((r) => r.role === "worker-b")?.current === "team-agency-resident-l1");
	// unassign ordinary, then resident-retire l1 (now unbound) works with confirm
	const unassignOrd = await safeText(() => def.execute({ action: "unassign", session: "session-worker-x", team: "alpha" }, execFor("session-coord")));
	const unassignL1 = await safeText(() => def.execute({ action: "unassign", name: "l1", team: "alpha" }, execFor("session-coord")));
	const retired = await safeText(() => def.execute({ action: "resident-retire", name: "l1" }, execFor("session-coord")));
	check("t171-B8-unassign-ordinary-and-lifecycle: unassign 普通会话（role 省略按该队唯一现任推断）；resident 解绑后 roster resident-retire 可执行（经人类确认）",
		unassignOrd.includes("已解绑") && unassignL1.includes("已解绑") && retired.includes("resident 成功") && policy.get().teams[0].roles.find((r) => r.role === "worker-a")?.current === null);
}
// ---------------------------------------------------------------------------
// t-171 verifier fixes (sessions output/filter, missing session, retired-name
// hint, coordinator-only seating, confirm-time coordinator TOCTOU)
// ---------------------------------------------------------------------------
{
	const sessPolicy = makePolicy([
		teamRow({ name: "blue", roles: [
			{ role: "coordinator", current: "session-coord", history: [] },
			{ role: "reader", current: "session-worker-x", history: [] },
		], alerting: undefined }),
		teamRow({ name: "red", roles: [
			{ role: "coordinator", current: "session-coord", history: [] },
		], alerting: undefined }),
	]);
	const sessIds = ["session-coord", "session-worker-x", "session-other", "team-agency-resident-l1", "session-far"];
	const memberships = new Map([["session-coord", "A"], ["session-worker-x", "B"], ["session-other", "A"], ["team-agency-resident-l1", "B"], ["session-far", "C"]]);
	const registry = {
		list: () => [{ id: "A", title: "A", mainDirectory: WS1 }, { id: "B", title: "B", mainDirectory: WS1 }],
		environments: { mainDirectory: () => WS1 },
		resolveBySession: (id) => { const wid = memberships.get(id); return wid === undefined ? undefined : { id: wid, defaultEnvironmentId: "env-" + wid, mainDirectory: WS1 }; },
	};
	const lifecycleSess = { listResidents: () => [{ id: "team-agency-resident-l1", name: "l1", workspaceId: "B", desired: "active", actual: "idle", owner: "plugin" }], resolveResident: (n) => n === "l1" ? "team-agency-resident-l1" : undefined };
	const { def: sessDef } = makeRosterTool({
		policy: sessPolicy, lifecycle: lifecycleSess, registry,
		agents: { "session-coord": { id: "session-coord", status: "idle", session: { header: { id: "session-coord", cwd: WS1 } } } },
		sessionQuery: { listSessions: async () => sessIds.map((id) => ({ header: { id, cwd: id === "session-far" ? "/far" : WS1, createdAt: 1, title: id === "session-other" ? "Other" : "" } })) },
	});
	const blue = await safeText(() => sessDef.execute({ action: "sessions", team: "blue" }, execFor("session-coord")));
	const red = await safeText(() => sessDef.execute({ action: "sessions", team: "red" }, execFor("session-coord")));
	const allSess = await safeText(() => sessDef.execute({ action: "sessions" }, execFor("session-coord")));
	const pageSess = await safeText(() => sessDef.execute({ action: "sessions", limit: 1, cursor: 1 }, execFor("session-coord")));
	const profilePage = await safeText(() => sessDef.execute({ action: "sessions", scope: "profile", limit: 1, cursor: 1 }, execFor("session-coord")));
	const wsA = await safeText(() => sessDef.execute({ action: "sessions", workspaceId: "A" }, execFor("session-coord")));
	const wsB = await safeText(() => sessDef.execute({ action: "sessions", workspaceId: "B", scope: "profile" }, execFor("session-coord")));
	const wsBNoScope = await safeText(() => sessDef.execute({ action: "sessions", workspaceId: "B" }, execFor("session-coord")));
	const profileAll = await safeText(() => sessDef.execute({ action: "sessions", scope: "profile" }, execFor("session-coord")));
	const { def: denySessDef } = makeRosterTool({
		policy: sessPolicy, lifecycle: lifecycleSess, registry, confirmAnswer: "取消",
		agents: { "session-coord": { id: "session-coord", status: "idle", session: { header: { id: "session-coord", cwd: WS1 } } } },
		sessionQuery: { listSessions: async () => sessIds.map((id) => ({ header: { id, cwd: id === "session-far" ? "/far" : WS1, createdAt: 1 } })) },
	});
	const profileDenied = await safeText(() => denySessDef.execute({ action: "sessions", scope: "profile" }, execFor("session-coord")));
	check("t171-D-sessions-format-filter: roster sessions 输出会话列表（非 resident 模板），含 id/live|cwd、total/nextCursor；默认从 A 只返回 A 真实归属（session-coord、session-other；blue 的 worker-x 在 B 被排除，team=blue 也只剩 1 条 blue/coordinator）；team=red 同一 session 标 red/coordinator（不标 blue）；不筛 team 时列出多绑定；显式 workspaceId=A 只回 A、scope=profile+workspaceId=B 只回 B；分页 total 保持过滤后总数",
		blue.includes("会话列表（本页 1 条 / 总计 1 条）") && !blue.includes("resident 列表") && blue.includes("session-coord") && !blue.includes("session-worker-x") && blue.includes("blue/coordinator") && blue.includes("cwd=")
			&& red.includes("会话列表（本页 1 条 / 总计 1 条）") && red.includes("session-coord") && red.includes("red/coordinator") && !red.includes("blue/coordinator")
			&& allSess.includes("会话列表（本页 2 条 / 总计 2 条）") && allSess.includes("blue/coordinator、red/coordinator") && allSess.includes("live") && allSess.includes("offline") && allSess.includes("session-other") && !allSess.includes("session-worker-x") && !allSess.includes("team-agency-resident-l1") && !allSess.includes("session-far")
		&& pageSess.includes("本页 1 条 / 总计 2 条") && !pageSess.includes("下一页")
		&& profilePage.includes("本页 1 条 / 总计 5 条") && profilePage.includes("下一页：cursor=2")
		&& wsA.includes("会话列表（本页 2 条 / 总计 2 条）") && wsA.includes("session-coord") && wsA.includes("session-other") && !wsA.includes("session-worker-x")
		&& wsB.includes("会话列表（本页 2 条 / 总计 2 条）") && wsB.includes("session-worker-x") && wsB.includes("team-agency-resident-l1") && !wsB.includes("session-other")
		&& wsBNoScope.includes("scope-denied") && wsBNoScope.includes("scope=profile") && wsBNoScope.includes("当前工作区 A")
		&& profileAll.includes("会话列表（本页 5 条 / 总计 5 条）") && profileAll.includes("session-far")
		&& profileDenied.includes("confirmation-denied") && !profileDenied.includes("session-other"));
	check("t171-B6-isolation (coordinator 19:05 ruling replay): 同 cwd 两 workspace A/B 归属明确时，从 A 默认 sessions 只回 A（2 条：session-coord、session-other；不混 B 的 worker-x/resident）；显式 workspaceId=A 只回 A（2 条）；显式 workspaceId=B 在 scope=workspace 下 scope-denied，scope=profile 确认后只回 B（worker-x、resident l1 两条，不混 A）；取消 confirmation-denied 不泄露内容",
		allSess.includes("会话列表（本页 2 条 / 总计 2 条）") && !allSess.includes("session-worker-x") && !allSess.includes("team-agency-resident-l1") && !allSess.includes("session-far")
			&& wsA.includes("总计 2 条") && !wsA.includes("session-worker-x") && !wsA.includes("team-agency-resident-l1")
			&& wsB.includes("总计 2 条") && !wsB.includes("session-other") && !wsB.includes("session-coord") && wsB.includes("team-agency-resident-l1")
			&& wsBNoScope.includes("scope-denied")
			&& profileAll.includes("总计 5 条") && profileAll.includes("session-far")
			&& profileDenied.includes("confirmation-denied") && !profileDenied.includes("session-other"));

	// B6 third-round (coordinator 19:12 ruling): a team workspace directory that maps to
	// multiple workspace ids must not make all of them "current"; unbound loose session
	// at the shared cwd must not be attributed to either workspace.
	{
		const sharedPolicy = makePolicy([teamRow({ name: "red", roles: [{ role: "coordinator", current: "session-coord", history: [] }], alerting: undefined })]);
		const sharedReg = { list: () => [{ id: "A", title: "A", mainDirectory: WS1 }, { id: "B", title: "B", mainDirectory: WS1 }], environments: { mainDirectory: () => WS1 }, resolveBySession: () => undefined };
		const sharedSessions = { listSessions: async () => ["session-coord", "session-b", "loose"].map((id) => ({ header: { id, cwd: WS1, createdAt: 1 } })) };
		const sharedLifecycle = { listResidents: () => [{ id: "team-agency-resident-rb", name: "rb", workspaceId: "B", desired: "active", actual: "idle", owner: "plugin" }], resolveResident: (n) => n === "rb" ? "team-agency-resident-rb" : undefined };
		const { def: sharedDef } = makeRosterTool({ policy: sharedPolicy, lifecycle: sharedLifecycle, registry: sharedReg, sessionQuery: sharedSessions });
		const noBindSess = await safeText(() => sharedDef.execute({ action: "sessions" }, execFor("session-coord")));
		const noBindList = await safeText(() => sharedDef.execute({ action: "resident-list" }, execFor("session-coord")));
		const noBindGet = await safeText(() => sharedDef.execute({ action: "resident-get", name: "rb" }, execFor("session-coord")));
		sharedReg.resolveBySession = (id) => id === "session-coord" ? { id: "A", defaultEnvironmentId: "env-A", mainDirectory: WS1 } : id === "session-b" ? { id: "B", defaultEnvironmentId: "env-B", mainDirectory: WS1 } : undefined;
		const { def: boundDef } = makeRosterTool({ policy: sharedPolicy, lifecycle: sharedLifecycle, registry: sharedReg, sessionQuery: sharedSessions });
		const bindSess = await safeText(() => boundDef.execute({ action: "sessions" }, execFor("session-coord")));
		const bindB = await safeText(() => boundDef.execute({ action: "sessions", workspaceId: "B", scope: "profile" }, execFor("session-coord")));
		const bindList = await safeText(() => boundDef.execute({ action: "resident-list" }, execFor("session-coord")));
		const bindGet = await safeText(() => boundDef.execute({ action: "resident-get", name: "rb" }, execFor("session-coord")));
		const profAll = await safeText(() => boundDef.execute({ action: "sessions", scope: "profile" }, execFor("session-coord")));
		check("t171-B6-shared-dir-ambiguous (third-round verifier): 共享目录 A/B + red 队 workspace=该目录、caller 无 registry 绑定时：单路径映射多 id 不全算归属 → sessions/resident-list/resident-get 默认按 ambiguous/unavailable 拒绝（不返回 B 的 session-b/rb）；恢复 caller 绑定 A 后默认只回 A（session-coord 1 条），confirmed B 只回 session-b 1 条；unbound loose（共享 cwd）排除于 A/B/无过滤 profile 视图（不重复归入两区）",
			noBindSess.includes("workspace-unavailable") && noBindSess.includes("无法确定归属") && !noBindSess.includes("session-b") && !noBindSess.includes("loose")
				&& noBindList.includes("workspace-unavailable") && noBindList.includes("无法确定归属") && !noBindList.includes("name=rb")
				&& noBindGet.includes("workspace-unavailable") && noBindGet.includes("无法确定归属") && !noBindGet.includes("desired=active")
				&& bindSess.includes("会话列表（本页 1 条 / 总计 1 条）") && bindSess.includes("session-coord") && !bindSess.includes("session-b") && !bindSess.includes("loose")
				&& bindB.includes("会话列表（本页 1 条 / 总计 1 条）") && bindB.includes("session-b") && !bindB.includes("session-coord") && !bindB.includes("loose")
				&& bindList.includes("当前工作区 A 无 resident") && !bindList.includes("name=rb")
				&& bindGet.includes("scope-denied") && !bindGet.includes("team-agency-resident-rb") && !bindGet.includes("ws-b") && !bindGet.includes("workspaceId=B")
				&& profAll.includes("会话列表（本页 2 条 / 总计 2 条）") && profAll.includes("session-coord") && profAll.includes("session-b") && !profAll.includes("loose"));
	}

	// B6-R3b (reviewer final): team workspace dir maps to ZERO registry ids and caller
	// has no binding → cwd mapping shared by A/B must be ambiguous, NOT raw cwd fallback
	// that lets bound A/B sessions in.
	{
		const r3bPolicy = makePolicy([teamRow({ name: "red", workspace: "/unregistered-team-dir", roles: [{ role: "coordinator", current: "session-coord", history: [] }], alerting: undefined })]);
		const r3bReg = { list: () => [{ id: "A", title: "A", mainDirectory: WS1 }, { id: "B", title: "B", mainDirectory: WS1 }], environments: { mainDirectory: () => WS1 }, resolveBySession: (id) => id === "sa" ? { id: "A", mainDirectory: WS1 } : id === "sb" ? { id: "B", mainDirectory: WS1 } : undefined };
		const r3bSessions = { listSessions: async () => ["sa", "sb", "loose", "session-coord"].map((id) => ({ header: { id, cwd: WS1, createdAt: 1 } })) };
		const r3bLifecycle = { listResidents: () => [{ id: "team-agency-resident-rb", name: "rb", workspaceId: "B", desired: "active", actual: "idle", owner: "plugin" }], resolveResident: () => undefined };
		const { def: r3bDef } = makeRosterTool({ policy: r3bPolicy, lifecycle: r3bLifecycle, registry: r3bReg, sessionQuery: r3bSessions });
		const r3bSess = await safeText(() => r3bDef.execute({ action: "sessions" }, execFor("session-coord")));
		const r3bList = await safeText(() => r3bDef.execute({ action: "resident-list" }, execFor("session-coord")));
		// restore caller binding A: team dir still unregistered → caller binding wins; only A-bound sessions appear, loose excluded.
		r3bReg.resolveBySession = (id) => id === "session-coord" || id === "sa" ? { id: "A", mainDirectory: WS1 } : id === "sb" ? { id: "B", mainDirectory: WS1 } : undefined;
		const { def: r3bBoundDef } = makeRosterTool({ policy: r3bPolicy, lifecycle: r3bLifecycle, registry: r3bReg, sessionQuery: r3bSessions });
		const r3bRestored = await safeText(() => r3bBoundDef.execute({ action: "sessions" }, execFor("session-coord")));
		// unique cwd mapping fallback: registry only maps caller cwd uniquely to C.
		const r3bUniqueReg = { list: () => [{ id: "C", title: "C", mainDirectory: WS1 }], environments: { mainDirectory: () => WS1 }, resolveBySession: (id) => id === "sc" ? { id: "C", mainDirectory: WS1 } : undefined };
		const r3bUniqueSessions = { listSessions: async () => [{ header: { id: "sc", cwd: WS1, createdAt: 1 } }, { header: { id: "sb", cwd: "/other", createdAt: 1 } }] };
		const { def: r3bUniqueDef } = makeRosterTool({ policy: r3bPolicy, lifecycle: r3bLifecycle, registry: r3bUniqueReg, sessionQuery: r3bUniqueSessions });
		const r3bUnique = await safeText(() => r3bUniqueDef.execute({ action: "sessions" }, execFor("session-coord")));
		check("t171-B6-R3b-unregistered-team-dir: 团队 workspace=未注册目录且 caller 无绑定时按 cwd 映射回退（A/B 共享→ambiguous 拒绝，不让已绑定 sa/sb 凭 cwd 进入默认结果；resident-list 同样不泄）; 恢复 caller 绑定 A 后只回 A-bound（sa 1 条，排除 sb/loose）; caller cwd 唯一映射 C 时回退只回 C-bound（sc）",
			r3bSess.includes("workspace-unavailable") && r3bSess.includes("无法确定归属") && !r3bSess.includes("sa") && !r3bSess.includes("sb") && !r3bSess.includes("loose")
				&& r3bList.includes("workspace-unavailable") && r3bList.includes("无法确定归属") && !r3bList.includes("name=rb")
				&& r3bRestored.includes("会话列表（本页 2 条 / 总计 2 条）") && r3bRestored.includes("sa") && r3bRestored.includes("session-coord") && !r3bRestored.includes("sb") && !r3bRestored.includes("loose")
				&& r3bUnique.includes("会话列表（本页 1 条 / 总计 1 条）") && r3bUnique.includes("sc") && !r3bUnique.includes("sb"));
	}

	// B6-R9: multi-team different directories, each uniquely mapped → ALL those workspaces are current;
	// the caller's own binding only disambiguates a single directory that maps to multiple ids.
	{
		const r9Policy = makePolicy([
			teamRow({ name: "team-a", workspace: "/ws-a", roles: [{ role: "coordinator", current: "session-coord", history: [] }], alerting: undefined }),
			teamRow({ name: "team-b", workspace: "/ws-b", roles: [{ role: "coordinator", current: "session-coord", history: [] }], alerting: undefined }),
		]);
		const r9Reg = { list: () => [{ id: "A", title: "A", mainDirectory: "/ws-a" }, { id: "B", title: "B", mainDirectory: "/ws-b" }, { id: "C", title: "C", mainDirectory: "/ws-c" }], environments: { mainDirectory: () => "" }, resolveBySession: (id) => id === "session-coord" || id === "sa" ? { id: "A", mainDirectory: "/ws-a" } : id === "sb" ? { id: "B", mainDirectory: "/ws-b" } : id === "sc" ? { id: "C", mainDirectory: "/ws-c" } : undefined };
		const r9Sessions = { listSessions: async () => ["sa", "sb", "sc"].map((id) => ({ header: { id, cwd: id === "sa" ? "/ws-a" : id === "sb" ? "/ws-b" : "/ws-c", createdAt: 1 } })) };
		const { def: r9Def } = makeRosterTool({ policy: r9Policy, lifecycle: { listResidents: () => [] }, registry: r9Reg, sessionQuery: r9Sessions });
		const r9Default = await safeText(() => r9Def.execute({ action: "sessions" }, execFor("session-coord")));
		const r9A = await safeText(() => r9Def.execute({ action: "sessions", workspaceId: "A" }, execFor("session-coord")));
		const r9B = await safeText(() => r9Def.execute({ action: "sessions", workspaceId: "B" }, execFor("session-coord")));
		const r9C = await safeText(() => r9Def.execute({ action: "sessions", workspaceId: "C" }, execFor("session-coord")));
		check("t171-B6-R9-multiteam-different-dirs: 多队不同目录各有唯一映射（A、B）→ 全部算当前：默认 sessions 回 A+B（sa/sb 共 2 条，排除 C 的 sc）；显式 workspaceId=A 只回 sa、workspaceId=B 只回 sb（都属当前，无需确认）；跨区 workspaceId=C 在 scope=workspace 报 scope-denied；说明「同目录多 id 才用自身绑定消歧」",
			r9Default.includes("会话列表（本页 2 条 / 总计 2 条）") && r9Default.includes("sa") && r9Default.includes("sb") && !r9Default.includes("sc")
				&& r9A.includes("会话列表（本页 1 条 / 总计 1 条）") && r9A.includes("sa") && !r9A.includes("sb")
				&& r9B.includes("会话列表（本页 1 条 / 总计 1 条）") && r9B.includes("sb") && !r9B.includes("sa")
				&& r9C.includes("scope-denied") && r9C.includes("scope=profile"));
	}

	const mp = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: null, history: [] },
	] })]);
	const { def: mdef } = makeRosterTool({ policy: mp, lifecycle: { listResidents: () => [] }, sessions: ["session-coord"] });
	const badAssign = await safeText(() => mdef.execute({ action: "assign", session: "missing-session", team: "alpha", role: "ghost" }, execFor("session-coord")));
	const badSetRole = await safeText(() => mdef.execute({ action: "set-role", team: "alpha", role: "ghost2", session: "missing-session" }, execFor("session-coord")));
	check("t171-B8-missing-session: assign 与 set-role 都校验普通会话真实存在（活动 agents 或 sessionQuery.listSessions）；missing-session 被拒并指路 team_agency_roster action=sessions，零写入（不建 ghost/ghost2 角色）",
		badAssign.includes("不存在") && badAssign.includes("team_agency_roster action=sessions") && badSetRole.includes("不存在") && badSetRole.includes("team_agency_roster action=sessions")
			&& !mp.get().teams[0].roles.some((r) => r.role === "ghost" || r.role === "ghost2"));

	const rp = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: null, history: [] },
	] })]);
	const retiredLifecycle = { listResidents: () => [{ id: "team-agency-resident-r1", name: "iris", workspaceId: "ws-a", desired: "retired", actual: "offline", owner: "none" }], resolveResident: () => undefined };
	const { def: rdef } = makeRosterTool({ policy: rp, lifecycle: retiredLifecycle });
	const byName = await safeText(() => rdef.execute({ action: "assign", team: "alpha", name: "iris", role: "worker-a" }, execFor("session-coord")));
	const byId = await safeText(() => rdef.execute({ action: "assign", team: "alpha", sessionId: "team-agency-resident-r1", role: "worker-a" }, execFor("session-coord")));
	check("t171-B8-retired-name-hint: retired resident 按 name 与 sessionId 指派都给出同一指路（desired=retired、只有 active resident 可入队、先 team_agency_roster action=resident-resume name=/sessionId=），name 路径不再只说去 list；零写入",
		byName.includes("desired=retired") && byName.includes("team_agency_roster action=resident-resume name=iris") && byName.includes("只有 active resident")
			&& byId.includes("desired=retired") && byId.includes("team_agency_roster action=resident-resume sessionId=team-agency-resident-r1") && byId.includes("只有 active resident")
			&& rp.get().teams[0].roles.every((r) => r.role === "coordinator" || r.current === null));

	const anyTeam = teamRow({ policy: { writer: "any" }, roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: null, history: [] },
		{ role: "worker-b", current: "session-worker-x", history: [{ session: "session-worker-x", from: 1, until: null }] },
	] });
	const ap = makePolicy([anyTeam]);
	const { def: adef } = makeRosterTool({ policy: ap, lifecycle: { listResidents: () => [] }, sessions: ["session-coord", "session-worker-x"] });
	const anyAssign = await safeText(() => adef.execute({ action: "assign", team: "alpha", session: "session-worker-x", role: "worker-a" }, execFor("session-worker-x")));
	const anyUnassign = await safeText(() => adef.execute({ action: "unassign", team: "alpha", session: "session-worker-x" }, execFor("session-worker-x")));
	const anyLifecycle = { createResident: async () => ({ id: "team-agency-resident-nope", name: "nope", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin" }), retireResident: async () => ({}), removeResident: async () => ({}) };
	const anySummon = await runSummonAction({ args: { action: "create", name: "nope", workspaceId: "ws-a", team: "alpha", role: "new-seat" }, policy: ap, lifecycle: anyLifecycle, exec: execFor("session-worker-x"), confirm: async () => true, roster: { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } } });
	check("t171-B-gate-coordinator-only: 即使 policy.writer=any，assign/unassign/summon create(team) 仍强制仅该队现任 coordinator 可调用（非 coordinator 被拒，文案含 policy.writer=any；summon 为 write-denied 且零建会话/零入队），零写入",
		anyAssign.includes("只允许该队现任 coordinator 会话 session-coord") && anyAssign.includes("policy.writer=any")
			&& anyUnassign.includes("只允许该队现任 coordinator 会话 session-coord")
			&& anySummon.ok === false && anySummon.error.code === "write-denied" && anySummon.error.message.includes("只允许该队现任 coordinator")
			&& ap.get().teams[0].roles.find((r) => r.role === "worker-a").current === null
			&& ap.get().teams[0].roles.find((r) => r.role === "worker-b").current === "session-worker-x"
			&& !ap.get().teams[0].roles.some((r) => r.role === "new-seat"));

	const tp = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker", current: null, history: [] },
	] })]);
	const tCalls = [];
	const tl = {
		createResident: async (args, exec, confirm) => { tCalls.push("create"); const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" }); if (!ok) throw Object.assign(new Error("拒绝"), { code: "confirmation-denied" }); return { id: "team-agency-resident-toctou", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" }; },
		retireResident: async (args) => { tCalls.push("retire:" + args.name); return { id: "team-agency-resident-toctou", name: args.name, desired: "retired" }; },
		removeResident: async (args) => { tCalls.push("remove:" + args.name); return { removed: true }; },
	};
	const tRes = await runSummonAction({
		args: { action: "create", name: "fern", workspaceId: "ws-a", team: "alpha", role: "newseat" }, policy: tp, lifecycle: tl, exec: execFor("session-coord"),
		confirm: async () => { await tp.transact(undefined, (draft) => { draft.teams.find((t) => t.name === "alpha").roles.find((r) => r.role === "coordinator").current = "session-other"; }); return true; },
		roster: { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } },
	});
	check("t171-B7-toctou-coordinator-change: summon create(team) 确认期间 coordinator 从 session-coord 换成 session-other ⇒ 确认返回后事务内 writerGate 复检失败（write-denied），不落座；新 resident fern 被回滚 retire+remove，不留半成品/不建 newseat 角色",
		tRes.ok === false && tRes.error.code === "roster-write-failed" && tRes.error.message.includes("已回滚") && tRes.error.message.includes("写前复检")
			&& tCalls.join(",") === "create,retire:fern,remove:fern"
			&& tp.get().teams[0].roles.find((r) => r.role === "coordinator").current === "session-other"
			&& !tp.get().teams[0].roles.some((r) => r.role === "newseat"));
}
// ---------------------------------------------------------------------------
// t-171 reviewer B1/B2/B3/B4/B5/B6 (existing-resident rollback safety, TOCTOU,
// multi-binding unassign, validation, resident caller guard, cross-workspace gate)
// ---------------------------------------------------------------------------
{
	// B1: a pre-existing (idempotent createResident) resident must never be rolled back / destroyed.
	const teamId = "team-agency-resident-l1";
	const p1 = makePolicy([
		teamRow({ name: "alpha", roles: [
			{ role: "coordinator", current: "session-coord", history: [] },
			{ role: "l1", current: teamId, history: [{ session: teamId, from: 1, until: null }] },
		] }),
		teamRow({ name: "beta", roles: [{ role: "coordinator", current: "session-coord", history: [] }] }),
	]);
	let residents1 = [{ id: teamId, name: "l1", workspaceId: "ws-b", desired: "active", actual: "idle", owner: "plugin" }];
	const calls1 = [];
	const lc1 = {
		listResidents: () => residents1.map((r) => ({ ...r })),
		resolveResident: (name) => residents1.find((r) => r.name === name && r.desired === "active")?.id,
		createResident: async (args) => { calls1.push("create:" + args.name); const existing = residents1.find((r) => r.name === args.name && r.desired === "active"); return existing === undefined ? null : { ...existing }; },
		retireResident: async (args) => { calls1.push("retire:" + args.name); residents1 = residents1.map((r) => r.name === args.name ? { ...r, desired: "retired", actual: "offline" } : r); return { name: args.name, desired: "retired" }; },
		removeResident: async (args) => { calls1.push("remove:" + args.name); residents1 = residents1.filter((r) => r.name !== args.name); return { removed: true }; },
	};
	const roster1 = { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } };
	const createWith = (name, team, role) => runSummonAction({ args: { action: "create", name, workspaceId: "ws-b", team, role }, policy: p1, lifecycle: lc1, exec: execFor("session-coord"), confirm: async () => true, roster: roster1 });
	const crossBind = await createWith("l1", "beta", "l1");
	const afterCross = { calls: calls1.length, residents: residents1.length, alpha: p1.get().teams.find((t) => t.name === "alpha").roles.find((r) => r.role === "l1")?.current };
	const sameSeat = await createWith("l1", "alpha", "l1");
	const afterSame = { calls: calls1.length, residents: residents1.length };
	check("t171-B1-reuse-no-destroy: 既有 resident l1 已绑 alpha/l1，再 create(team=beta,role=l1) 预检按既有 resident id 发现已绑别处 ⇒ already-member 拒绝，create/retire/remove 全未调用、l1 仍在生命周期且 alpha/l1 现任保持；同座位重试 create(team=alpha,role=l1) 按幂等成功返回（不调用 create、不写、不滚）",
		crossBind.ok === false && crossBind.error.code === "already-member" && afterCross.calls === 0 && afterCross.residents === 1 && afterCross.alpha === teamId
			&& sameSeat.ok === true && sameSeat.idempotent === true && sameSeat.message.includes("幂等") && afterSame.calls === 0 && afterSame.residents === 1);

	const p2 = makePolicy([teamRow({ name: "alpha", roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "r2", current: null, history: [] },
	] })]);
	let residents2 = [{ id: "team-agency-resident-l2", name: "l2", workspaceId: "ws-b", desired: "active", actual: "idle", owner: "plugin" }];
	const calls2 = [];
	const lc2 = {
		listResidents: () => residents2.map((r) => ({ ...r })),
		resolveResident: (name) => residents2.find((r) => r.name === name && r.desired === "active")?.id,
		createResident: async (args, exec, confirm) => { calls2.push("create:" + args.name); await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" }); return { ...residents2.find((r) => r.name === args.name) }; },
		retireResident: async (args) => { calls2.push("retire:" + args.name); return { desired: "retired" }; },
		removeResident: async (args) => { calls2.push("remove:" + args.name); return { removed: true }; },
	};
	const failReuse = await runSummonAction({
		args: { action: "create", name: "l2", workspaceId: "ws-b", team: "alpha", role: "r2" }, policy: p2, lifecycle: lc2, exec: execFor("session-coord"),
		confirm: async () => { await p2.transact(undefined, (draft) => { draft.teams.find((t) => t.name === "alpha").roles.find((r) => r.role === "coordinator").current = "session-other"; }); return true; },
		roster: { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } },
	});
	check("t171-B1-reuse-failure-no-rollback: 既有未绑定 resident l2 经 create(team) 复用后遇名册写失败：只报「未回滚/未注销既有 resident」，不调用 retire/remove、l2 仍在生命周期、role r2 未落座（仅本次新建才回滚）",
		failReuse.ok === false && failReuse.error.code === "roster-write-failed" && failReuse.error.message.includes("未回滚") && failReuse.error.message.includes("既有 resident")
			&& calls2.join(",") === "create:l2" && residents2.length === 1 && p2.get().teams[0].roles.find((r) => r.role === "r2")?.current === null);

	// B2: team deleted/recreated (createdAt changed) during the create confirmation.
	const p3 = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker", current: null, history: [] },
	] })]);
	const calls3 = [];
	const lc3 = {
		listResidents: () => [],
		createResident: async (args, exec, confirm) => { calls3.push("create"); await confirm({ action: "create", name: args.name, desired: "active" }); return { id: "team-agency-resident-recreated", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" }; },
		retireResident: async () => { calls3.push("retire"); return { desired: "retired" }; },
		removeResident: async () => { calls3.push("remove"); return { removed: true }; },
	};
	const recreated = await runSummonAction({
		args: { action: "create", name: "reed", workspaceId: "ws-a", team: "alpha", role: "newseat" }, policy: p3, lifecycle: lc3, exec: execFor("session-coord"),
		confirm: async () => { await p3.transact(undefined, (draft) => { const old = draft.teams.find((t) => t.name === "alpha"); draft.teams = draft.teams.map((t) => t.name === "alpha" ? { ...JSON.parse(JSON.stringify(old)), createdAt: old.createdAt + 5000 } : t); }); return true; },
		roster: { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } },
	});
	check("t171-B2-toctou-team-recreated: summon create(team) 确认期间团队被删队重建（同名但 createdAt 变化）⇒ 事务内 createdAt 复检失败，不落座并回滚本次新建 resident（retire+remove），重建后的团队无 newseat 角色",
		recreated.ok === false && recreated.error.code === "roster-write-failed" && recreated.error.message.includes("createdAt")
			&& calls3.join(",") === "create,retire,remove" && !p3.get().teams.find((t) => t.name === "alpha").roles.some((r) => r.role === "newseat"));

	// B3: unassign a non-first binding of a multi-team ordinary session.
	const bp3 = makePolicy([
		teamRow({ name: "alpha", roles: [
			{ role: "coordinator", current: "session-coord", history: [] },
			{ role: "worker-a", current: "session-worker-x", history: [{ session: "session-worker-x", from: 1, until: null }] },
		] }),
		teamRow({ name: "beta", roles: [
			{ role: "coordinator", current: "session-coord", history: [] },
			{ role: "worker-b", current: "session-worker-x", history: [{ session: "session-worker-x", from: 2, until: null }] },
		] }),
	]);
	const { def: bdef } = makeRosterTool({ policy: bp3, lifecycle: { listResidents: () => [] }, sessions: ["session-coord", "session-worker-x"] });
	const unBeta = await safeText(() => bdef.execute({ action: "unassign", team: "beta", session: "session-worker-x" }, execFor("session-coord")));
	check("t171-B3-unassign-nonfirst-binding: 普通会话 session-worker-x 同时为 alpha/worker-a（全局第一个绑定）与 beta/worker-b 现任：unassign team=beta（role 省略按本队唯一现任推断）成功解绑 beta/worker-b，alpha/worker-a 保持（不再用全局第一个绑定报 not-member）",
		unBeta.includes("已解绑") && bp3.get().teams.find((t) => t.name === "beta").roles.find((r) => r.role === "worker-b").current === null
			&& bp3.get().teams.find((t) => t.name === "alpha").roles.find((r) => r.role === "worker-a").current === "session-worker-x");

	// B4: validation parity with set-role.
	const vp4 = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: null, history: [] },
	] })]);
	const { def: vdef } = makeRosterTool({ policy: vp4, lifecycle: { listResidents: () => [] }, sessions: ["session-coord", "session-worker-x"] });
	const starRole = await safeText(() => vdef.execute({ action: "assign", team: "alpha", session: "session-worker-x", role: "*" }, execFor("session-coord")));
	const weirdSid = await safeText(() => vdef.execute({ action: "assign", team: "alpha", session: "weird|id", role: "worker-a" }, execFor("session-coord")));
	const controlRole = await safeText(() => vdef.execute({ action: "unassign", team: "alpha", session: "session-worker-x", role: "bad\nrole" }, execFor("session-coord")));
	check("t171-B4-assign-unassign-validation: assign/unassign 走 readRoleName/readSessionId 校验：role='*' 拒绝、含换行控制字符的 role 拒绝、含 | 的 session id 拒绝，全部零写入（不留非法角色/现任）",
		starRole.includes("角色名不能是 *") && weirdSid.includes("session 不能包含换行或 | 字符") && controlRole.includes("角色名不能包含控制字符或换行")
			&& vp4.get().teams[0].roles.every((r) => r.role === "coordinator" || r.current === null));

	// B5: resident caller cannot call assign/unassign (same guard as other roster writes).
	const rp5 = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: null, history: [] },
	] })]);
	const { def: resCallerDef } = makeRosterTool({ policy: rp5, lifecycle: { listResidents: () => [], assertNotResident(id) { if (id.startsWith("team-agency-resident-")) throw Object.assign(new Error("resident-independent"), { code: "resident-independent" }); } }, sessions: ["session-coord", "session-worker-x"] });
	const residentCallerAssign = await safeText(() => resCallerDef.execute({ action: "assign", team: "alpha", session: "session-worker-x", role: "worker-a" }, execFor("team-agency-resident-coord")));
	const residentCallerUnassign = await safeText(() => resCallerDef.execute({ action: "unassign", team: "alpha", session: "session-worker-x", role: "worker-a" }, execFor("team-agency-resident-coord")));
	check("t171-B5-resident-caller-guard: resident 会话调用 assign/unassign 被与其它名册写动作相同的 resident 守卫拒绝（文案含 resident 会话不能作为团队成员/协调者 + resident-independent），零写入",
		residentCallerAssign.includes("resident 会话不能作为团队成员/协调者执行该操作") && residentCallerAssign.includes("resident-independent")
			&& residentCallerUnassign.includes("resident 会话不能作为团队成员/协调者执行该操作")
			&& rp5.get().teams[0].roles.find((r) => r.role === "worker-a").current === null);

	// B6: cross-workspace workspaceId must go through confirmation for resident-list/get.
	const rp6 = makePolicy([teamRow({ roles: [{ role: "coordinator", current: "session-coord", history: [] }] })]);
	const rec6 = [{ id: "team-agency-resident-rb", name: "rb", workspaceId: "ws-b", desired: "active", actual: "idle", owner: "plugin" }];
	const lc6 = { listResidents: () => rec6, resolveResident: (n) => n === "rb" ? "team-agency-resident-rb" : undefined };
	const reg6 = { list: () => [{ id: "ws-a", mainDirectory: WS1 }, { id: "ws-b", mainDirectory: WS2 }], resolveBySession: () => ({ id: "ws-a" }) };
	const { def: allowDef6 } = makeRosterTool({ policy: rp6, lifecycle: lc6, registry: reg6 });
	const { def: denyDef6 } = makeRosterTool({ policy: rp6, lifecycle: lc6, registry: reg6, confirmAnswer: "取消" });
	const listCross = await safeText(() => allowDef6.execute({ action: "resident-list", workspaceId: "ws-b" }, execFor("session-coord")));
	const getCross = await safeText(() => allowDef6.execute({ action: "resident-get", name: "rb", workspaceId: "ws-b" }, execFor("session-coord")));
	const listCrossDenied = await safeText(() => denyDef6.execute({ action: "resident-list", workspaceId: "ws-b" }, execFor("session-coord")));
	const getCrossDenied = await safeText(() => denyDef6.execute({ action: "resident-get", name: "rb", workspaceId: "ws-b" }, execFor("session-coord")));
	const getWrongWs = await safeText(() => allowDef6.execute({ action: "resident-get", name: "rb", workspaceId: "ws-a" }, execFor("session-coord")));
	const getProfileWrong = await safeText(() => allowDef6.execute({ action: "resident-get", name: "rb", scope: "profile", workspaceId: "ws-a" }, execFor("session-coord")));
	const listProfileA = await safeText(() => allowDef6.execute({ action: "resident-list", scope: "profile", workspaceId: "ws-a" }, execFor("session-coord")));
	check("t171-B6-resident-workspaceId-confirm: resident-list/get 显式 workspaceId=ws-b ≠ 当前 ws-a 时走人类确认：确认后可读；取消返回 confirmation-denied 且不返回 resident 记录内容（不再零弹窗读别区）",
		listCross.includes("name=rb") && getCross.includes("name=rb")
			&& listCrossDenied.includes("confirmation-denied") && !listCrossDenied.includes("name=rb")
			&& getCrossDenied.includes("confirmation-denied") && !getCrossDenied.includes("desired=active"));
	check("t171-B6-resident-strict-workspace: 给错 workspaceId=ws-a（resident 实际在 ws-b）直接按 ws-a not-found/拒绝，不弹确认、不泄露 ws-b 或真实 resident id；scope=profile+workspaceId=ws-a 确认后也只严格过滤 ws-a（not-found / 0 条，不返回 B 记录）；scope=profile 不指定 workspaceId 确认后才可跨区读",
		getWrongWs.includes("not-found") && getWrongWs.includes("ws-a") && !getWrongWs.includes("ws-b") && !getWrongWs.includes("team-agency-resident-rb")
			&& getProfileWrong.includes("not-found") && !getProfileWrong.includes("ws-b") && !getProfileWrong.includes("team-agency-resident-rb") && !getProfileWrong.includes("desired=active")
			&& listProfileA.includes("0 条") && !listProfileA.includes("name=rb") && !listProfileA.includes("team-agency-resident-rb")
			&& getCross.includes("name=rb"));

	// B7/B9: summon create(team) non-coordinator / occupied role / rollback guards live in release-0101 too.
	const gp7 = makePolicy([teamRow({ roles: [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "worker-a", current: "session-worker-x", history: [{ session: "session-worker-x", from: 1, until: null }] },
		{ role: "worker-b", current: null, history: [] },
	] })]);
	const gCalls = [];
	let gResidents = [];
	const gl7 = {
		listResidents: () => gResidents.map((r) => ({ ...r })),
		createResident: async (args, exec, confirm) => { gCalls.push("create:" + args.name); const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" }); if (!ok) throw Object.assign(new Error("拒绝"), { code: "confirmation-denied" }); const rec = { id: "team-agency-resident-g1", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" }; gResidents.push(rec); return rec; },
		retireResident: async (args) => { gCalls.push("retire:" + args.name); gResidents = gResidents.map((r) => r.name === args.name ? { ...r, desired: "retired" } : r); return { name: args.name, desired: "retired" }; },
		removeResident: async (args) => { gCalls.push("remove:" + args.name); gResidents = gResidents.filter((r) => r.name !== args.name); return { removed: true }; },
	};
	const gRoster = { writeRosterMirror: async () => ({ ok: true }), sections: { sync() {} } };
	const foreignCreate = await runSummonAction({ args: { action: "create", name: "g1", workspaceId: "ws-a", team: "alpha", role: "worker-b" }, policy: gp7, lifecycle: gl7, exec: execFor("session-intruder"), confirm: async () => true, roster: gRoster });
	const occupiedCreate = await runSummonAction({ args: { action: "create", name: "g2", workspaceId: "ws-a", team: "alpha", role: "worker-a" }, policy: gp7, lifecycle: gl7, exec: execFor("session-coord"), confirm: async () => true, roster: gRoster });
	const callsBeforeRollback = gCalls.slice();
	const failingPolicy = { get: () => gp7.get(), transact: async () => { throw Object.assign(new Error("simulated roster write failure"), { code: "write-failed" }); } };
	const rollbackCreate = await runSummonAction({ args: { action: "create", name: "g3", workspaceId: "ws-a", team: "alpha", role: "worker-b" }, policy: failingPolicy, lifecycle: gl7, exec: execFor("session-coord"), confirm: async () => true, roster: gRoster });
	check("t171-B7-summon-create-team-guards: release-0101 覆盖 summon create(team) 缺权限（非 coordinator → write-denied，createResident 0 次）、role 占用（role-occupied，createResident 0 次）与名册写失败回滚（retire+remove，resident 不残留、role 未落座，createResident 1 次）",
		foreignCreate.ok === false && foreignCreate.error.code === "write-denied" && occupiedCreate.ok === false && occupiedCreate.error.code === "role-occupied"
			&& callsBeforeRollback.length === 0 && rollbackCreate.ok === false && rollbackCreate.error.code === "roster-write-failed" && rollbackCreate.error.message.includes("已回滚")
			&& gCalls.join(",") === "create:g3,retire:g3,remove:g3" && gResidents.length === 0
			&& !gp7.get().teams[0].roles.some((r) => r.role === "worker-b" && r.current !== null));
}
// ---------------------------------------------------------------------------
// A: neutral team hints (no biased "先用 upsert-team 建队" left in lib)
// ---------------------------------------------------------------------------
{
	const libDir = path.join(REPO, "lib");
	const hits = [];
	for (const name of fs.readdirSync(libDir).filter((n) => n.endsWith(".js"))) {
		const text = fs.readFileSync(path.join(libDir, name), "utf8");
		for (const line of text.split(/\r?\n/)) {
			if (/(先用|用).{0,30}(upsert-team).{0,10}(创建|建队)/u.test(line) && !line.includes("/team_session") && !line.includes("resident")) hits.push(`${name}: ${line.trim().slice(0, 120)}`);
		}
	}
	check("t171-A2-lib-hints: lib 下所有原「无团队/团队不存在 → 先用 upsert-team 建队」提示均已改成不带偏版本（同时提到 /team_session 建 worker 会话、upsert-team 登记普通会话、resident 入队 create/assign）；例外：纯动作说明不算", hits.length === 0);
	check("t171-D-readme: README 版本 0.10.1；含建队工作流（/team_session vs upsert-team+set-role；resident 不可手动 set-role）、summon create 的 team/role + roster assign/unassign、workspace 说明、send 寻址放 targetSessionId/targets（无 target 参数）、revive/revive-batch、resident 跨工作区 scope=profile/workspaceId、面板按当前 team 分组/各队成员数/读数按成员 session id 跨 cwd 含自己",
		README.includes("0.10.1") && README.includes("/team_session") && README.includes("resident-independent") && README.includes("team_agency_roster action=assign")
			&& README.includes("team_agency_summon action=create") && README.includes("workspace") && README.includes("targetSessionId") && README.includes("没有 `target` 参数")
			&& README.includes("dead/unloaded") && README.includes("team_agency_rotate action=prepare") && README.includes("revive-batch")
			&& README.includes("scope=profile") && README.includes("workspaceId") && README.includes("按当前会话所属") && README.includes("session id")
			&& README.includes("policy.writer=any") && README.includes("强制仅该队现任 coordinator") && README.includes("scope-denied") && README.includes("confirmation-denied"));
}
// ---------------------------------------------------------------------------
// C: read-surface per-member liveness by own session id (cross-cwd + self)
// ---------------------------------------------------------------------------
{
	const now = Date.now();
	const read = [];
	const surfaces = new Map([
		["session-self", { events: [{ type: "assistant/message", time: now - 60_000 }] }],
		["same-1", { events: [{ type: "assistant/message", time: now - 60_000 }] }],
		["member-cross", { events: [{ type: "assistant/message", time: now - 45 * 60_000 }] }],
	]);
	const records = [
		{ header: { id: "session-self", cwd: "/cwd-a", createdAt: 1 }, live: false },
		{ header: { id: "same-1", cwd: "/cwd-a", createdAt: 2 }, live: false },
		{ header: { id: "member-cross", cwd: "/cwd-b", createdAt: 3 }, live: false },
		{ header: { id: "member-unknown", cwd: "/cwd-c", createdAt: 4 }, live: false },
	];
	const agents = new Map([["session-self", { id: "session-self", status: "idle" }]]);
	const ctx = {
		get: () => undefined,
		agents: { get: (id) => agents.get(id) },
		sessionQuery: {
			listSessions: async () => records,
			readSurface: async (id) => { read.push(id); const s = surfaces.get(id); if (s === undefined) throw new Error("unreadable " + id); return s; },
		},
	};
	const view = normalizePolicy({ ...DEFAULT_POLICY, teams: [teamRow({ roles: [
		{ role: "coordinator", current: "session-self", history: [] },
		{ role: "worker", current: "member-cross", history: [] },
		{ role: "worker2", current: "member-unknown", history: [] },
	] })] });
	const policy = { get: () => view, placementLine: () => "存储：测试" };
	const payload = await buildPanelPayload(ctx, policy, { sessionId: "session-self" });
	const by = (sid) => (payload?.teams?.members ?? []).find((m) => m.session === sid);
	check("t171-C11-read-surface: 名册成员活性按每位成员 session id 单独取（跨 cwd + 含当前会话自己）；真取不到才 unknown；当前会话只读一次（不因成员回填重复计数）",
		payload?.ok === true && by("session-self")?.verdict === "ok" && by("session-self")?.state === "idle" && by("session-self")?.silentMinutes !== null
			&& by("member-cross")?.verdict === "dead" && by("member-cross")?.state === "not-live" && by("member-cross")?.silentMinutes === 45
			&& by("member-unknown")?.verdict === "unknown" && by("member-unknown")?.silentMinutes === null
			&& read.includes("member-cross") && read.includes("member-unknown") && read.filter((id) => id === "session-self").length === 1);
}
// ---------------------------------------------------------------------------
// C: client panel (loaded from the real bundle) — per-team grouping/readings
// ---------------------------------------------------------------------------
const SOURCE = fs.readFileSync(path.join(REPO, "lib", "client.js"), "utf8");
let definition = null;
const documentStub = { querySelector() { return null; }, createElement() { return { dataset: {}, style: {}, setAttribute() {}, appendChild() {} }; }, head: { appendChild() {} }, body: { appendChild() {}, removeChild() {} } };
const windowStub = { __ModuleLoader__: { load(v) { definition = v; } }, location: { pathname: "/" }, isSecureContext: false, setTimeout, open() {} };
new Function("window", "document", SOURCE)(windowStub, documentStub);
const React = { createElement(type, props, ...children) { return { type, props: props || {}, children }; }, useState(v) { return [typeof v === "function" ? v() : v, () => {}]; }, useRef(v) { return { current: v }; }, useSyncExternalStore(s, g) { return g(); }, useCallback(f) { return f; }, Fragment: Symbol("Fragment") };
const mod = definition.factory((s) => { if (s === "react") return React; throw new Error("req " + s); });
const T = mod.__testing;
const zh = {
	activitiesRosterAllNormal: "全员正常（{m} 人）",
	activitiesRosterSummary: "{n} 人需关注（另 {ok} 人已读正常）· {k} 人读数不可得",
	activitiesRosterOkSome: "已读 {ok} 人正常 · {k} 人读数不可得",
	activitiesRosterAllUnknown: "全员读数不可得（{m} 人）",
	activitiesRosterTeamLine: "{team}：{summary} · {params}",
	activitiesRosterParams: "参数：阈值 {silentMinutes} 分钟 · 接近 {nearRatio} · 间隔 {remindEveryMinutes} 分钟 · 静音 {muted} · 隐藏 {hidden} 位",
	activitiesRosterParamsUnknown: "参数：读数不可得",
	activitiesRosterMutedYes: "是", activitiesRosterMutedNo: "否",
	activitiesRosterPendingCount: "待你确认换届 {p} 项",
	activitiesRosterAttention: "{team}/{role}：等你确认换届（现任 {member}，继任者 {successor}）",
	activitiesRosterFailed: "{member} 已失联 · 最后动静 {last}",
	activitiesRosterSilent: "{member} 已静默 {n} 分钟（阈值 {threshold}）",
	activitiesRosterMore: "另有 {count} 条需关注",
	sessionToolsTimeUnknown: "未知", sessionToolsTimeNow: "刚刚", sessionToolsTimeMinutes: "{n}分钟", sessionToolsTimeHours: "{n}小时", sessionToolsTimeDays: "{n}天", sessionToolsTimeMonths: "{n}个月", sessionToolsTimeYears: "{n}年",
};
const t = (key) => zh[key] === undefined ? key : zh[key];
const blankPayload = (roles, members, alerting, pending = []) => ({
	ok: true, teams: { present: true, lines: [], roles, members, alerting },
	pending: { present: true, lines: [], rows: pending }, watchdogs: { present: true, lines: [], rows: [] },
	tasksTail: { present: true, lines: [], derived: [], rows: [] }, sessions: { present: true, lines: [], rows: [], tail: [], page: null }, inbox: { present: true, lines: [], rows: [] },
});
const rosterItems = (payload, sessionId = "session-me") => T.panelRosterItems(payload, sessionId, t, NOW);
const summaryOf = (items, team) => items.find((i) => i.id === "team-agency-roster:summary:" + team);

// multi-team 5 + 1, each team counts only its own members and shows its own params
{
	const roles = [{ team: "alpha", role: "coordinator", current: "session-me" }];
	const members = [{ team: "alpha", role: "coordinator", session: "session-me", verdict: "ok", state: "idle", silentMinutes: 1, lastActivityAt: NOW - 60000 }];
	for (let i = 1; i <= 4; i += 1) {
		roles.push({ team: "alpha", role: "r" + i, current: "session-a" + i });
		members.push({ team: "alpha", role: "r" + i, session: "session-a" + i, verdict: "ok", state: "idle", silentMinutes: 1, lastActivityAt: NOW - 60000 });
	}
	roles.push({ team: "beta", role: "coordinator", current: "session-me" });
	members.push({ team: "beta", role: "coordinator", session: "session-me", verdict: "ok", state: "idle", silentMinutes: 1, lastActivityAt: NOW - 60000 });
	const alerting = [
		{ team: "alpha", silentMinutes: 30, nearRatio: 0.8, remindEveryMinutes: 5, muted: false, hiddenMembers: [] },
		{ team: "beta", silentMinutes: 60, nearRatio: 0.5, remindEveryMinutes: 0, muted: true, hiddenMembers: [] },
	];
	const items = rosterItems(blankPayload(roles, members, alerting));
	const a = summaryOf(items, "alpha"), b = summaryOf(items, "beta");
	check("t171-C10-multiteam: 当前会话所属多个 team（alpha 5 人 + beta 1 人）分别成组、各自只算本队成员：alpha「全员正常（5 人）」/beta「全员正常（1 人）」，并各显本队参数（alpha 阈值 30/接近 80%/间隔 5/静音 否；beta 阈值 60/接近 50%/间隔 0/静音 是）；不出现跨队总数",
		items.length === 2 && a !== undefined && b !== undefined && items[0].id === "team-agency-roster:summary:alpha" && items[1].id === "team-agency-roster:summary:beta"
			&& a.text.includes("全员正常（5 人）") && a.text.includes("参数：阈值 30 分钟 · 接近 80% · 间隔 5 分钟 · 静音 否 · 隐藏 0 位")
			&& b.text.includes("全员正常（1 人）") && b.text.includes("参数：阈值 60 分钟 · 接近 50% · 间隔 0 分钟 · 静音 是 · 隐藏 0 位")
			&& !a.text.includes("6 人") && !b.text.includes("6 人"));
}
// 0/1/5/6 unknown with m=6, alerts+unknown, pending+unknown
{
	const build = (unknownCount, opts = {}) => {
		const roles = []; const members = [];
		for (let i = 0; i < 6; i += 1) {
			const sid = i === 0 ? "session-me" : "session-m" + i;
			roles.push({ team: "alpha", role: "r" + i, current: sid });
			const unknown = i >= 6 - unknownCount;
			members.push({ team: "alpha", role: "r" + i, session: sid, verdict: unknown ? "unknown" : "ok", state: unknown ? "unknown" : "idle", silentMinutes: unknown ? null : 1, lastActivityAt: unknown ? null : NOW - 60000 });
		}
		if (opts.deadOne) members[1] = { ...members[1], verdict: "dead", state: "unknown", silentMinutes: 45, lastActivityAt: NOW - 45 * 60000 };
		const alerting = [{ team: "alpha", silentMinutes: 30, nearRatio: 0.8, remindEveryMinutes: 0, muted: false, hiddenMembers: [] }];
		return blankPayload(roles, members, alerting, opts.pending ? [{ team: "alpha", role: "r0", current: "session-me", successor: "session-next", expiresAt: NOW + 600000 }] : []);
	};
	const sum = (unknownCount, opts) => summaryOf(rosterItems(build(unknownCount, opts)), "alpha")?.text ?? "";
	const s0 = sum(0), s1 = sum(1), s5 = sum(5), s6 = sum(6);
	check("t171-C12-unknown: k=0→全员正常（m 人）；k=1→已读 5 人正常 · 1 人读数不可得；k=5→已读 1 人正常 · 5 人读数不可得；k=6→全员读数不可得（6 人）",
		s0.includes("全员正常（6 人）") && s1.includes("已读 5 人正常 · 1 人读数不可得") && s5.includes("已读 1 人正常 · 5 人读数不可得") && s6.includes("全员读数不可得（6 人）"));
	const alertUnknown = sum(1, { deadOne: true });
	const pendingUnknown = sum(1, { pending: true });
	const alertNoUnknown = sum(0, { deadOne: true });
	check("t171-C12-alert-pending: 有告警+未知 →「{n} 人需关注（另 {m−n−k} 人已读正常）· {k} 人读数不可得」；有 pending+未知 → n 计待确认人、另计已读正常与未知；保证 m≥n+k（m=6：n=1,k=1,ok=4；pending：n=1,k=1,ok=4 且含待你确认换届 1 项）",
		alertUnknown.includes("alpha：1 人需关注（另 4 人已读正常）· 1 人读数不可得") && pendingUnknown.includes("alpha：1 人需关注（另 4 人已读正常）· 1 人读数不可得 · 待你确认换届 1 项")
			&& pendingUnknown.includes("静音 否"));
	check("t171-B11-alert-k0: 有告警且 k=0 时汇总按模板保留「· 0 人读数不可得」（m=6：n=1、ok=5、k=0），锁定当前字面行为", alertNoUnknown.includes("alpha：1 人需关注（另 5 人已读正常）· 0 人读数不可得"));
	// i18n templates exist in both dictionaries
	check("t171-C12-i18n: client.js 中英文两套字典均含新模板 activitiesRosterTeamLine / activitiesRosterParams / activitiesRosterParamsUnknown / activitiesRosterOkSome / activitiesRosterAllUnknown / activitiesRosterSummary(带 {ok}/{k}) / activitiesRosterPendingCount / activitiesRosterMutedYes|No",
		(SOURCE.match(/activitiesRosterTeamLine:/gu) ?? []).length === 2 && (SOURCE.match(/activitiesRosterParams:/gu) ?? []).length === 2
			&& (SOURCE.match(/activitiesRosterParamsUnknown:/gu) ?? []).length === 2 && (SOURCE.match(/activitiesRosterOkSome:/gu) ?? []).length === 2
			&& (SOURCE.match(/activitiesRosterAllUnknown:/gu) ?? []).length === 2 && SOURCE.includes("activitiesRosterSummary: \"{n} 人需关注（另 {ok} 人已读正常）· {k} 人读数不可得\"")
			&& SOURCE.includes("activitiesRosterSummary: \"{n} need attention ({ok} others read healthy) · {k} unreadable\"")
			&& (SOURCE.match(/activitiesRosterPendingCount:/gu) ?? []).length === 2 && (SOURCE.match(/activitiesRosterMutedYes:/gu) ?? []).length === 2 && (SOURCE.match(/activitiesRosterMutedNo:/gu) ?? []).length === 2);
	// non-member -> []
	const non = rosterItems(blankPayload([{ team: "alpha", role: "coordinator", current: "session-other" }], [], []), "session-outsider");
	check("t171-C10-nonmember: 当前会话不是任何 team 现任 → 名册段 0 项（只显示当前 session 所属 team）", non.length === 0);
}
// ---------------------------------------------------------------------------
// B7: summon create(team) still works through the real tool wrapper (red on baseline: team rejected)
// ---------------------------------------------------------------------------
{
	const createdPolicy = makePolicy([teamRow({ roles: [{ role: "coordinator", current: "session-coord", history: [] }, { role: "worker", current: null, history: [] }] })]);
	const lifecycle = {
		createResident: async (args, exec, confirm, options) => { const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" }); if (!ok) throw Object.assign(new Error("拒绝"), { code: "confirmation-denied" }); return { id: "team-agency-resident-new", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" }; },
		retireResident: async (args) => ({ name: args.name, desired: "retired" }),
		removeResident: async () => ({ removed: true }),
		listResidents: () => [],
	};
	const roster = { writerGate: __testing.writerGate, sections: { sync: () => {} }, writeRosterMirror: async () => ({ ok: true }) };
	const result = await runSummonAction({ args: { action: "create", name: "new", workspaceId: "ws-a", team: "alpha" }, policy: createdPolicy, lifecycle, exec: execFor("session-coord"), confirm: async () => true, roster });
	const worker = createdPolicy.get().teams[0].roles.find((r) => r.role === "new");
	check("t171-B7-summon-create-team: summon create 带 team（role 默认=name）经受控路径写入该队 roster；结果文本显示已入队且未迁移 pairs/信任；不指定 team 的 create 仍为无队",
		result.ok === true && worker?.current === "team-agency-resident-new" && formatSummonResult(result).includes("已入队：团队 alpha · 角色 new")
			&& formatSummonResult(result).includes("未迁移 pairs/信任") && createdPolicy.get().pairs.length === 0);
}

// ---------------------------------------------------------------------------
// t-173/t-175: revive-batch uses roster current holders ∩ the full lifecycle pool.
// Residents with empty/missing stored team are seat-free/recoverable; stale stored
// seats are excluded from candidates (t-175 F1, see the t175 block below).
// ---------------------------------------------------------------------------
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const r1 = rid(1), r2 = rid(2), r3 = rid(3), r4 = rid(4), orphan = rid(9);
	const roles = [
		{ role: "coordinator", current: "session-coord-live", history: [] },
		{ role: "lushi-1", current: r1, history: [] },
		{ role: "lushi-2", current: r2, history: [] },
		{ role: "lushi-3", current: r3, history: [] },
		{ role: "lushi-4", current: r4, history: [] },
	];
	const policy = makePolicy([teamRow({ name: "shuangli", workspace: WS1, roles, alerting: undefined })]);
	const calls = [];
	let previews = 0;
	const residentRows = [
		{ id: r1, name: "lushi-1", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "" },
		{ id: r2, name: "lushi-2", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin", team: "" },
		{ id: r3, name: "lushi-3", workspaceId: "ws-b", desired: "active", actual: "offline", owner: "none", team: "" },
		{ id: r4, name: "lushi-4", workspaceId: "ws-a", desired: "deleted", actual: "offline", owner: "none", team: "" },
		{ id: orphan, name: "orphan", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "" },
	];
	const lifecycle = {
		listResidents: () => residentRows,
		listMembers: () => [],
		resumeResident: async (args) => { calls.push(["resumeResident", args]); return { id: args.sessionId, desired: "active", actual: "idle" }; },
		resumeMember: async (req) => { calls.push(["resumeMember", req]); return { id: req.sessionId }; },
		setMemberAuto: async (req) => { calls.push(["setMemberAuto", req]); return { ...req }; },
	};
	const outsider = await runRecoverShellAction({ action: "revive-batch", args: { team: "shuangli" }, policy, lifecycle, exec: { agent: { id: "session-outsider" } }, confirm: async () => { previews += 1; return true; } });
	const callsAfterOutsider = calls.length;
	const previewsAfterOutsider = previews;
	const previewsSeen = [];
	const all = await runRecoverShellAction({ action: "revive-batch", args: { team: "shuangli" }, policy, lifecycle, exec: { agent: { id: "session-coord-live" } }, confirm: async (p) => { previewsSeen.push(p); previews += 1; return true; } });
	const callsAfterAll = calls.length;
	const none = await runRecoverShellAction({ action: "revive-batch", args: { team: "shuangli", roles: ["lushi-9"] }, policy, lifecycle, exec: { agent: { id: "session-coord-live" } }, confirm: async () => { previews += 1; return true; } });
	const noneText = formatRecoverShellResult(none);
	const callsAfterNone = calls.length;
	const one = await runRecoverShellAction({ action: "revive-batch", args: { team: "shuangli", roles: ["lushi-3"] }, policy, lifecycle, exec: { agent: { id: "session-coord-live" } }, confirm: async () => true });
	const h = all.counts ?? {};
	check("t173-revive-batch-assigned-resident: roster 现任(5) 与全量 lifecycle resident 池按 session id 匹配——team 为空/缺失的已分配 resident 仍计入；coordinator 普通会话单列非生命周期不可恢复；dead resident 经 resumeResident 按纯 sessionId 恢复，live/deleted/orphan 不入候选；roles 过滤与 0 项分列计数/文案正确",
		outsider.ok === true && outsider.readOnly === true && outsider.mode === "resume" && outsider.candidates.length === 2 && outsider.candidates.map((c) => c.id).join(",") === `${r1},${r3}` && outsider.candidates.every((c) => c.kind === "resident") && callsAfterOutsider === 0 && previewsAfterOutsider === 0
			&& all.ok === true && all.mode === "resume" && all.results.length === 2 && all.results.every((r) => r.ok === true && r.kind === "resident") && all.recovered === 2 && all.succeeded === 2 && all.failed === 0 && previewsSeen.length === 1
			&& previewsSeen[0].candidates.map((c) => `${c.role}:${c.id}`).join("|") === `lushi-1:${r1}|lushi-3:${r3}`
			&& h.rosterCurrent === 5 && h.lifecycleMembers === 4 && h.lifecycleResidentMembers === 4 && h.lifecycleMemberRows === 0 && h.lifecyclePool === 5 && h.recoverableCurrent === 4 && h.staleSeatCurrent === 0 && h.liveCurrent === 1 && h.deadCurrent === 2 && h.otherCurrent === 1 && h.nonLifecycleCurrent === 1 && h.filteredOutByRoles === 0 && h.candidates === 2 && h.recovered === 2 && h.succeeded === 2 && h.failed === 0
			&& calls.slice(callsAfterOutsider, callsAfterAll).length === 2 && calls.slice(callsAfterOutsider, callsAfterAll).every(([n]) => n === "resumeResident")
			&& calls.slice(callsAfterOutsider, callsAfterAll).every(([, a]) => Object.keys(a).join(",") === "sessionId")
			&& calls.slice(callsAfterOutsider, callsAfterAll).map(([, a]) => a.sessionId).join(",") === `${r1},${r3}`
			&& none.ok === true && none.mode === "resume" && none.candidates.length === 0 && none.results.length === 0 && none.counts.filteredOutByRoles === 2 && none.counts.recovered === 0 && none.counts.succeeded === 0 && none.counts.failed === 0 && callsAfterAll === callsAfterNone && previews === 1
			&& noneText.startsWith("resume 批次：0 项") && noneText.includes("没有可恢复候选") && noneText.includes("没有符合条件的 dead") && noneText.includes("roster 现任 5 人") && noneText.includes("生命周期内现任 4 条（resident 池 4 条、成员行 0 条；已活 1 人、dead 现任 2 人；roles=lushi-9 过滤掉 2 个 dead 现任、其它非活非 dead 状态 1 人）") && noneText.includes("seat 已变不可恢复 0 条（不计入候选）") && noneText.includes("非生命周期现任（普通会话，不可由生命周期恢复）1 人") && noneText.includes("最终候选 0 人")
			&& one.ok === true && one.candidates.length === 1 && one.candidates[0].id === r3 && one.results.length === 1 && one.results[0].ok === true && calls.length === callsAfterNone + 1 && calls[callsAfterNone][0] === "resumeResident" && calls[callsAfterNone][1].sessionId === r3);
}
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const r5 = rid(5);
	const memberId = "session-worker-m";
	const policy = makePolicy([teamRow({ name: "shuangli2", workspace: WS1, roles: [
		{ role: "coordinator", current: "session-coord-2", history: [] },
		{ role: "lushi-5", current: r5, history: [] },
		{ role: "worker-m", current: memberId, history: [] },
	], alerting: undefined })]);
	const calls = [];
	const lifecycle = {
		listResidents: () => [{ id: r5, name: "lushi-5", workspaceId: "ws-a", desired: "active", actual: "offline", team: "" }],
		listMembers: () => [
			{ team: "", role: "", id: r5, desired: "active", actual: "offline" },
			{ team: "shuangli2", role: "worker-m", id: memberId, desired: "manual", actual: "offline" },
		],
		resumeResident: async (args) => { calls.push(["resumeResident", args]); return { id: args.sessionId, actual: "idle" }; },
		setMemberAuto: async (req) => { calls.push(["setMemberAuto", req]); return { ...req, autoRevive: req.enabled }; },
		resumeMember: async (req) => { calls.push(["resumeMember", req]); return { id: req.sessionId }; },
	};
	const auto = await runRecoverShellAction({ action: "revive-batch", args: { team: "shuangli2", mode: "auto", roles: ["worker-m", "lushi-5"] }, policy, lifecycle, exec: { agent: { id: "session-coord-2" } }, confirm: async () => true });
	const g = auto.counts ?? {};
	check("t173-revive-batch-resident-in-members: listMembers 中携带 resident id 的记录按 resident 处理（resumeResident）；seat 匹配的 lifecycle member 行 mode=auto 走 setMemberAuto(enabled:true, 存储 team/role/sessionId)；计数分列 resident/member 行；普通 coordinator 仍单列非生命周期",
		auto.ok === true && auto.mode === "auto" && auto.results.length === 2 && auto.results.every((r) => r.ok === true) && auto.recovered === 2 && auto.succeeded === 2 && auto.failed === 0 && auto.candidates.map((c) => `${c.role}:${c.kind}`).join("|") === "lushi-5:resident|worker-m:member"
			&& calls.length === 2 && calls[0][0] === "resumeResident" && calls[0][1].sessionId === r5 && Object.keys(calls[0][1]).join(",") === "sessionId"
			&& calls[1][0] === "setMemberAuto" && calls[1][1].team === "shuangli2" && calls[1][1].role === "worker-m" && calls[1][1].sessionId === memberId && calls[1][1].enabled === true
			&& g.rosterCurrent === 3 && g.lifecycleMembers === 2 && g.lifecycleResidentMembers === 1 && g.lifecycleMemberRows === 1 && g.lifecyclePool === 2 && g.recoverableCurrent === 2 && g.staleSeatCurrent === 0 && g.liveCurrent === 0 && g.deadCurrent === 2 && g.otherCurrent === 0 && g.nonLifecycleCurrent === 1 && g.candidates === 2 && g.recovered === 2 && g.succeeded === 2 && g.failed === 0);
}

// ---------------------------------------------------------------------------
// t-175 (F1/F2/F3/F4): stale stored seats are excluded; counts split
// resident/member; mode is returned in every branch; recovered/succeeded/failed.
// Faithful seat/member lookup in stubs (mirrors lifecycle.js seat/member).
// ---------------------------------------------------------------------------
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const teamName = "t175";
	const r1 = rid(1), r2 = rid(2), r3 = rid(3), r4 = rid(4);
	const m1 = "team-agency-t175-worker-a", m2 = "team-agency-t175-worker-b", m3 = "team-agency-t175-worker-c", m4 = "team-agency-t175-worker-d";
	const roles = [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "lushi-1", current: r1, history: [] },
		{ role: "lushi-2", current: r2, history: [] },
		{ role: "lushi-3", current: r3, history: [] },
		{ role: "lushi-4", current: r4, history: [] },
		{ role: "worker-a", current: m1, history: [] },
		{ role: "worker-b", current: m2, history: [] },
		{ role: "worker-c", current: m3, history: [] },
		{ role: "worker-d", current: m4, history: [] },
	];
	const policy = makePolicy([teamRow({ name: teamName, workspace: WS1, roles, alerting: undefined })]);
	const team = policy.get().teams[0];
	const incFor = (role) => { const slot = team.roles.find((entry) => entry.role === role); return revision([team.createdAt, team.workspace, slot.role, slot.current, slot.history]); };
	const residents = [
		{ id: r1, name: "lushi-1", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none" },
		{ id: r2, name: "lushi-2", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "prior" },
		{ id: r3, name: "lushi-3", workspaceId: "ws-b", desired: "active", actual: "offline", owner: "none", team: "" },
		{ id: r4, name: "lushi-4", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: teamName, role: "lushi-4" },
	];
	const memberRows = [
		{ team: teamName, role: "worker-a", id: m1, desired: "manual", actual: "offline", incarnation: incFor("worker-a") },
		{ team: "prior", role: "worker-b", id: m2, desired: "manual", actual: "offline", incarnation: "old" },
		{ team: "", role: "", id: m3, desired: "manual", actual: "offline", incarnation: "old" },
		{ team: teamName, role: "worker-d", id: m4, desired: "manual", actual: "offline", incarnation: "deadbeef" },
	];
	const calls = [];
	let previews = 0;
	const seatOk = (row) => {
		if (row.team !== team.name || row.team === "") return false;
		const slot = team.roles.find((entry) => entry.role === row.role);
		if (slot === undefined || slot.current !== row.id || team.mode !== "sessions" || slot.provisional || team.roles.some((entry) => entry.pending)) return false;
		if (row.incarnation && row.incarnation !== revision([team.createdAt, team.workspace, slot.role, slot.current, slot.history])) return false;
		if (!team.roles.some((entry) => entry.current === "session-coord" && !entry.provisional)) return false;
		return true;
	};
	const lifecycle = {
		listResidents: () => residents,
		listMembers: () => memberRows,
		resumeResident: async (args) => {
			calls.push(["resumeResident", args]);
			const row = residents.find((entry) => entry.id === args.sessionId);
			if (Object.keys(args).length !== 1 || !row) throw Object.assign(new Error("bad args"), { code: "resident-not-found" });
			if (row.team && !seatOk(row)) throw Object.assign(new Error("seat changed"), { code: "seat-changed" });
			return { id: row.id, desired: "active", actual: "idle" };
		},
		resumeMember: async (req) => {
			calls.push(["resumeMember", req]);
			const row = memberRows.find((entry) => entry.team === req.team && entry.role === req.role && entry.id === req.sessionId);
			if (!row) throw Object.assign(new Error("not found"), { code: "creation-unverified" });
			if (!seatOk(row)) throw Object.assign(new Error("seat changed"), { code: "seat-changed" });
			return { id: row.id, actual: "idle" };
		},
		setMemberAuto: async (req) => {
			calls.push(["setMemberAuto", req]);
			const row = memberRows.find((entry) => entry.team === req.team && entry.role === req.role && entry.id === req.sessionId);
			if (!row) throw Object.assign(new Error("not found"), { code: "creation-unverified" });
			if (!seatOk(row)) throw Object.assign(new Error("seat changed"), { code: "seat-changed" });
			if (req.enabled !== true) throw Object.assign(new Error("bad"), { code: "invalid-arguments" });
			return { ...req, autoRevive: true, actual: "idle" };
		},
	};
	const exec = { agent: { id: "session-coord" } };
	const outsiderAuto = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "auto" }, policy, lifecycle, exec: { agent: { id: "session-outsider" } }, confirm: async () => { previews += 1; return true; } });
	const callsAfterOutsider = calls.length;
	const previewsAfterOutsider = previews;
	const previewsSeen = [];
	const resumeAll = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "resume" }, policy, lifecycle, exec, confirm: async (p) => { previewsSeen.push(p); previews += 1; return true; } });
	const resumeCalls = calls.slice(callsAfterOutsider);
	const h = resumeAll.counts ?? {};
	const callsAfterResume = calls.length;
	const autoWorker = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "auto", roles: ["worker-a"] }, policy, lifecycle, exec, confirm: async () => true });
	const autoCalls = calls.slice(callsAfterResume);
	const callsAfterAutoWorker = calls.length;
	const autoZero = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "auto", roles: ["no-such"] }, policy, lifecycle, exec, confirm: async () => { previews += 1; return true; } });
	const autoZeroText = formatRecoverShellResult(autoZero);
	check("t175-revive-batch-stale-seat: 存储 seat 判型（忠实 lifecycle seat/member 查找）——旧非空 team/空 team 或 incarnation 失效的 member 行、旧非空 team 的 dead resident 均不计入候选而单列 staleSeatCurrent=4 与 unrecoverable 原因；无 team/空 team resident 与当前有效 seat 的 resident/member 仍可恢复（调用参数用存储 team/role）；mixed 0 项文案分列 resident 4/成员行 4、auto 零候选显示 auto 批次；counts 给出 recovered/succeeded/failed",
		outsiderAuto.ok === true && outsiderAuto.readOnly === true && outsiderAuto.mode === "auto" && outsiderAuto.candidates.map((c) => c.id).join(",") === `${r1},${r3},${r4},${m1}` && outsiderAuto.candidates.every((c) => c.kind === (c.id === m1 ? "member" : "resident")) && outsiderAuto.unrecoverable.map((c) => c.id).join(",") === `${r2},${m2},${m3},${m4}` && outsiderAuto.unrecoverable.every((c) => c.reason === "seat 已变，不可由 revive-batch 恢复") && callsAfterOutsider === 0 && previewsAfterOutsider === 0 && formatRecoverShellResult(outsiderAuto).includes("auto 模式")
			&& resumeAll.ok === true && resumeAll.mode === "resume" && resumeAll.results.length === 4 && resumeAll.results.every((r) => r.ok === true) && resumeAll.recovered === 4 && resumeAll.succeeded === 4 && resumeAll.failed === 0 && resumeAll.partial === false && previewsSeen.length === 1 && previewsSeen[0].detail.includes("另有 4 条 lifecycle 现任因存储 seat 已变不可恢复")
			&& resumeCalls.length === 4 && resumeCalls.filter(([n]) => n === "resumeResident").length === 3 && resumeCalls.filter(([n]) => n === "resumeMember").length === 1 && resumeCalls.every(([n, a]) => !["team-agency-resident-00000000-0000-4000-8000-000000000002", m2, m3, m4].includes(a.sessionId ?? a.id))
			&& JSON.stringify(resumeCalls.find(([n]) => n === "resumeMember")?.[1]) === JSON.stringify({ team: teamName, role: "worker-a", sessionId: m1 })
			&& h.rosterCurrent === 9 && h.lifecyclePool === 8 && h.lifecycleMembers === 8 && h.lifecycleResidentMembers === 4 && h.lifecycleMemberRows === 4 && h.recoverableCurrent === 4 && h.staleSeatCurrent === 4 && h.liveCurrent === 0 && h.deadCurrent === 4 && h.otherCurrent === 0 && h.nonLifecycleCurrent === 1 && h.filteredOutByRoles === 0 && h.candidates === 4 && h.recovered === 4 && h.succeeded === 4 && h.failed === 0 && resumeAll.unrecoverable.length === 4
			&& autoWorker.ok === true && autoWorker.mode === "auto" && autoWorker.candidates.length === 1 && autoWorker.candidates[0].id === m1 && autoWorker.results.length === 1 && autoWorker.results[0].ok === true && autoWorker.recovered === 1 && autoWorker.counts.recovered === 1 && autoWorker.counts.succeeded === 1 && autoWorker.counts.failed === 0 && autoWorker.counts.filteredOutByRoles === 3 && autoWorker.counts.staleSeatCurrent === 4
			&& autoCalls.length === 1 && autoCalls[0][0] === "setMemberAuto" && JSON.stringify(autoCalls[0][1]) === JSON.stringify({ team: teamName, role: "worker-a", sessionId: m1, enabled: true }) && callsAfterAutoWorker === callsAfterResume + 1
			&& autoZero.ok === true && autoZero.mode === "auto" && autoZero.candidates.length === 0 && autoZero.results.length === 0 && autoZero.counts.candidates === 0 && autoZero.counts.filteredOutByRoles === 4 && autoZero.counts.recovered === 0 && autoZero.counts.succeeded === 0 && autoZero.counts.failed === 0 && autoZero.counts.staleSeatCurrent === 4 && autoZero.unrecoverable.length === 4 && previews === 1
			&& autoZeroText.startsWith("auto 批次：0 项") && autoZeroText.includes("没有可恢复候选") && autoZeroText.includes("生命周期内现任 8 条（resident 池 4 条、成员行 4 条；已活 0 人、dead 现任 4 人；roles=no-such 过滤掉 4 个 dead 现任、其它非活非 dead 状态 0 人）") && autoZeroText.includes("seat 已变不可恢复 4 条（不计入候选）") && autoZeroText.includes("非生命周期现任（普通会话，不可由生命周期恢复）1 人") && autoZeroText.includes("最终候选 0 人"));
}
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const teamName = "mixed";
	const rids = Array.from({ length: 8 }, (_, i) => rid(i + 1));
	const worker = "team-agency-mixed-worker-00000001";
	const roles = [
		{ role: "coordinator", current: "session-coord", history: [] },
		...rids.map((id, i) => ({ role: `lushi-${i + 1}`, current: id, history: [] })),
		{ role: "worker", current: worker, history: [] },
	];
	const policy = makePolicy([teamRow({ name: teamName, workspace: WS1, roles, alerting: undefined })]);
	const residents = rids.map((id, i) => ({ id, name: `lushi-${i + 1}`, workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin", team: "" }));
	const memberRows = [{ team: teamName, role: "worker", id: worker, desired: "manual", actual: "idle" }];
	let calls = 0;
	const lifecycle = {
		listResidents: () => residents,
		listMembers: () => memberRows,
		resumeResident: async () => { calls += 1; throw new Error("must not call"); },
		resumeMember: async () => { calls += 1; throw new Error("must not call"); },
		setMemberAuto: async () => { calls += 1; throw new Error("must not call"); },
	};
	const zero = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "auto" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => true });
	const text = formatRecoverShellResult(zero);
	const c = zero.counts ?? {};
	check("t175-revive-batch-mixed-8plus1-auto-zero: 混合 8 resident + 1 member + 1 普通 coordinator：0 项文案分列「生命周期内现任 9 条（resident 池 8 条、成员行 1 条；已活 9 人、dead 现任 0 人、其它…0 人）」，不再误称 resident 9；mode=auto 零候选返回 mode 并显示「auto 批次：0 项」；recovered/succeeded/failed=0",
		zero.ok === true && zero.mode === "auto" && zero.readOnly !== true && zero.candidates.length === 0 && zero.results.length === 0 && calls === 0
			&& c.rosterCurrent === 10 && c.lifecycleMembers === 9 && c.lifecycleResidentMembers === 8 && c.lifecycleMemberRows === 1 && c.recoverableCurrent === 9 && c.staleSeatCurrent === 0 && c.liveCurrent === 9 && c.deadCurrent === 0 && c.otherCurrent === 0 && c.nonLifecycleCurrent === 1 && c.filteredOutByRoles === 0 && c.candidates === 0 && c.recovered === 0 && c.succeeded === 0 && c.failed === 0
			&& text.startsWith("auto 批次：0 项") && text.includes("没有可恢复候选") && text.includes("生命周期内现任 9 条（resident 池 8 条、成员行 1 条；已活 9 人、dead 现任 0 人、其它非活非 dead 状态 0 人）") && text.includes("seat 已变不可恢复 0 条（不计入候选）") && text.includes("非生命周期现任（普通会话，不可由生命周期恢复）1 人") && text.includes("最终候选 0 人") && !text.includes("其中生命周期 resident 成员"));
}
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const r1 = rid(1), r2 = rid(2);
	const roles = [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "lushi-1", current: r1, history: [] },
		{ role: "lushi-2", current: r2, history: [] },
	];
	const policy = makePolicy([teamRow({ name: "partial", workspace: WS1, roles, alerting: undefined })]);
	const residents = [
		{ id: r1, name: "lushi-1", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "" },
		{ id: r2, name: "lushi-2", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "" },
	];
	const lifecycle = {
		listResidents: () => residents,
		listMembers: () => [],
		resumeResident: async (args) => { if (args.sessionId === r2) throw Object.assign(new Error("seat changed"), { code: "seat-changed" }); return { id: args.sessionId, actual: "idle" }; },
		resumeMember: async () => { throw new Error("must not call"); },
		setMemberAuto: async () => { throw new Error("must not call"); },
	};
	const res = await runRecoverShellAction({ action: "revive-batch", args: { team: "partial", mode: "resume" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => true });
	const text = formatRecoverShellResult(res);
	check("t175-revive-batch-recovered-failed: 候选(2) 与执行结果区分——逐项 results ok/error 保留，counts/结果给出 recovered=1/succeeded=1/failed=1、partial=true；format 标注部分失败与失败 code",
		res.ok === true && res.candidates.length === 2 && res.results.length === 2 && res.results[0].ok === true && res.results[1].ok === false && res.results[1].error.code === "seat-changed" && res.counts.candidates === 2 && res.counts.recovered === 1 && res.counts.succeeded === 1 && res.counts.failed === 1 && res.recovered === 1 && res.succeeded === 1 && res.failed === 1 && res.partial === true && res.counts.staleSeatCurrent === 0 && text.includes("部分失败") && text.includes("已处理") && text.includes("失败 [seat-changed]"));
}

// ---------------------------------------------------------------------------
// t-176: only non-provisional current holders are formal members/operators
// (mirrors lifecycle seat(row, operator); another formal role stays valid).
// ---------------------------------------------------------------------------
{
	const rid = (n) => `team-agency-resident-00000000-0000-4000-8000-00000000000${n}`;
	const teamName = "provop";
	const r1 = rid(1);
	const worker = "team-agency-provop-worker-00000001";
	const roles = [
		{ role: "coordinator", current: "session-coord", history: [] },
		{ role: "lushi-1", current: r1, history: [] },
		{ role: "worker", current: worker, history: [] },
		{ role: "prov-helper", current: "session-prov-only", provisional: { at: 1, expiresAt: 4102444800000, session: "session-prov-only" }, history: [] },
		{ role: "dual-prov", current: "session-dual", provisional: { at: 1, expiresAt: 4102444800000, session: "session-dual" }, history: [] },
		{ role: "deputy", current: "session-dual", history: [] },
	];
	const policy = makePolicy([teamRow({ name: teamName, workspace: WS1, roles, alerting: undefined })]);
	const team = policy.get().teams[0];
	const residents = [{ id: r1, name: "lushi-1", workspaceId: "ws-a", desired: "active", actual: "offline", owner: "none", team: "" }];
	const slot = team.roles.find((entry) => entry.role === "worker");
	const workerInc = revision([team.createdAt, team.workspace, slot.role, slot.current, slot.history]);
	const memberRows = [{ team: teamName, role: "worker", id: worker, desired: "manual", actual: "offline", incarnation: workerInc }];
	const calls = [];
	let asks = 0;
	const formalOperator = (operator) => team.roles.some((entry) => entry.current === operator && !entry.provisional);
	const seatOk = (row, operator) => {
		if (row.team !== teamName) return false;
		const s = team.roles.find((entry) => entry.role === row.role);
		if (s === undefined || s.current !== row.id || team.mode !== "sessions" || s.provisional || team.roles.some((entry) => entry.pending)) return false;
		if (row.incarnation && row.incarnation !== revision([team.createdAt, team.workspace, s.role, s.current, s.history])) return false;
		return formalOperator(operator);
	};
	const lifecycle = {
		listResidents: () => residents,
		listMembers: () => memberRows,
		resumeResident: async (args, exec) => { calls.push(["resumeResident", args, exec?.agent?.id]); return { id: args.sessionId, actual: "idle" }; },
		resumeMember: async (req, exec) => {
			calls.push(["resumeMember", req, exec?.agent?.id]);
			const row = memberRows.find((entry) => entry.team === req.team && entry.role === req.role && entry.id === req.sessionId);
			if (!row) throw Object.assign(new Error("creation-unverified"), { code: "creation-unverified" });
			if (!seatOk(row, exec?.agent?.id)) throw Object.assign(new Error("not-member"), { code: "not-member" });
			return { id: row.id, actual: "idle" };
		},
		setMemberAuto: async (req, exec) => {
			calls.push(["setMemberAuto", req, exec?.agent?.id]);
			const row = memberRows.find((entry) => entry.team === req.team && entry.role === req.role && entry.id === req.sessionId);
			if (!row) throw Object.assign(new Error("creation-unverified"), { code: "creation-unverified" });
			if (!seatOk(row, exec?.agent?.id)) throw Object.assign(new Error("not-member"), { code: "not-member" });
			return { ...req, autoRevive: req.enabled, actual: "idle" };
		},
	};
	const ask = async () => { asks += 1; return true; };
	const provWorker = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "resume", roles: ["worker"] }, policy, lifecycle, exec: { agent: { id: "session-prov-only" } }, confirm: ask });
	const provResident = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "resume", roles: ["lushi-1"] }, policy, lifecycle, exec: { agent: { id: "session-prov-only" } }, confirm: ask });
	const provAuto = await runRecoverShellAction({ action: "auto", args: { team: teamName, mode: "enable", role: "worker", sessionId: worker }, policy, lifecycle, exec: { agent: { id: "session-prov-only" } }, confirm: ask });
	const callsAfterProv = calls.length;
	const asksAfterProv = asks;
	const dual = await runRecoverShellAction({ action: "revive-batch", args: { team: teamName, mode: "resume", roles: ["worker"] }, policy, lifecycle, exec: { agent: { id: "session-dual" } }, confirm: ask });
	const callsAfterDual = calls.length;
	const dualAuto = await runRecoverShellAction({ action: "auto", args: { team: teamName, mode: "enable", role: "worker", sessionId: worker }, policy, lifecycle, exec: { agent: { id: "session-dual" } }, confirm: ask });
	check("t176-revive-batch-provisional-operator: isCurrentMember 排除 provisional 现任（与 lifecycle seat(row,operator) 同规则）——仅 provisional 现任调用 revive-batch（worker/lushi-1 候选）按只读候选处理、0 确认 0 恢复；provisional 调用 auto enable 被 permission-denied 且 0 调用；同一 session 另有正式现任角色（deputy）时仍为正式成员：revive-batch 一次确认后 resumeMember(seat team/role/id) 成功、auto enable 调 setMemberAuto 成功",
		provWorker.ok === true && provWorker.readOnly === true && provWorker.mode === "resume" && provWorker.candidates.length === 1 && provWorker.candidates[0].id === worker && provWorker.reason.includes("provisional") && provWorker.reason.includes("只读候选")
			&& provResident.ok === true && provResident.readOnly === true && provResident.candidates.length === 1 && provResident.candidates[0].id === r1
			&& provAuto.ok === false && provAuto.error?.code === "permission-denied" && provAuto.error.message.includes("provisional")
			&& callsAfterProv === 0 && asksAfterProv === 0
			&& dual.ok === true && dual.readOnly === false && dual.mode === "resume" && dual.candidates.length === 1 && dual.results.length === 1 && dual.results[0].ok === true && dual.recovered === 1 && callsAfterDual === 1
			&& calls[0][0] === "resumeMember" && JSON.stringify(calls[0][1]) === JSON.stringify({ team: teamName, role: "worker", sessionId: worker }) && calls[0][2] === "session-dual"
			&& dualAuto.ok === true && dualAuto.mode === "enable" && calls.length === 2 && calls[1][0] === "setMemberAuto" && JSON.stringify(calls[1][1]) === JSON.stringify({ team: teamName, role: "worker", sessionId: worker, enabled: true }) && calls[1][2] === "session-dual"
			&& asks === 1);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nRELEASE 0.10.1 TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
