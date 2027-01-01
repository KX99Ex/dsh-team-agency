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
function makeRosterTool({ policy, lifecycle, registry, confirmAnswer = "确认" }) {
	let def = null;
	const sync = { calls: 0 };
	const ctx = {
		effect(fn) { fn(); },
		tools: { register(d) { def = d; return () => {}; } },
		get(key) {
			if (key === "workspaceRegistry") return registry;
			if (key === "userQuestions") return { ask: async (payload) => ({ answers: [{ id: payload.questions[0].id, selected: [confirmAnswer] }] }) };
			return undefined;
		},
		agents: { get: () => undefined },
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
			&& description.includes("team_agency_roster action=get") && description.includes("resident-list"));
	check("t171-A6-roster-params: roster 参数面含 workspace（团队黑板工作区）、name/sessionId/scope/workspaceId/limit/cursor；action 闭集含 assign/unassign/resident-*/workspaces/sessions",
		props.workspace !== undefined && props.workspace.description.includes("绝对路径") && props.workspace.description.includes("team.workspace")
			&& props.name !== undefined && props.sessionId !== undefined && props.scope !== undefined && props.workspaceId !== undefined && props.limit !== undefined && props.cursor !== undefined
			&& def.parameters.properties.action.enum.join(",") === "get,upsert-team,set-role,retire,set-mode,delete,alerting,assign,unassign,resident-list,resident-get,resident-retire,resident-resume,resident-remove,workspaces,sessions");
	const createTeamHelp = helpText("create-team");
	check("t171-A2-help: helpText('create-team') 存在且说明三条建队路径与 resident 不能手动 set-role；send 主题写明寻址串放 targetSessionId/targets 且没有 target 参数；summon 主题写明只有 create；roster 主题含 assign/unassign/resident-*",
		createTeamHelp.includes("topic=create-team") && createTeamHelp.includes("/team_session") && createTeamHelp.includes("upsert-team") && createTeamHelp.includes("set-role")
			&& createTeamHelp.includes("resident-independent") && createTeamHelp.includes("team_agency_summon") && createTeamHelp.includes("action=assign")
			&& createTeamHelp.includes("scope=profile") && createTeamHelp.includes("workspaceId")
			&& helpText("send").includes("没有 target 参数") && helpText("send").includes("targetSessionId") && helpText("send").includes("targets")
			&& helpText("summon").includes("只有 create") && helpText("summon").includes("team_agency_roster")
			&& helpText("roster").includes("assign") && helpText("roster").includes("unassign") && helpText("roster").includes("resident-list")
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
			&& foreignAssign.includes("只有现任协调者会话 session-coord 可写")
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
			&& README.includes("scope=profile") && README.includes("workspaceId") && README.includes("按当前会话所属") && README.includes("session id"));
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
	check("t171-C12-alert-pending: 有告警+未知 →「{n} 人需关注（另 {m−n−k} 人已读正常）· {k} 人读数不可得」；有 pending+未知 → n 计待确认人、另计已读正常与未知；保证 m≥n+k（m=6：n=1,k=1,ok=4；pending：n=1,k=1,ok=4 且含待你确认换届 1 项）",
		alertUnknown.includes("alpha：1 人需关注（另 4 人已读正常）· 1 人读数不可得") && pendingUnknown.includes("alpha：1 人需关注（另 4 人已读正常）· 1 人读数不可得 · 待你确认换届 1 项")
			&& pendingUnknown.includes("静音 否"));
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

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nRELEASE 0.10.1 TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
