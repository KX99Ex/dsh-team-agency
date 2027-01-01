// t-171 (0.10.1): summon is create-only; resident lifecycle/workspaces moved to
// roster (resident-tools). This file keeps the F6 shell coverage for summon
// create + recover lifecycle and adds the moved resident query/lifecycle cases.
import {
	SUMMON_ACTIONS, SUMMON_TOOL_PARAMETERS, buildSummonConfirm, createSummonToolDefinition,
	formatSummonResult, runSummonAction, validateSummonArgs,
} from "../lib/summon-tools.js";
import {
	AUTO_MODES, GC_SCOPES, buildRecoverConfirm, formatRecoverShellResult, isDeadCandidate, runRecoverShellAction,
} from "../lib/recover-shell.js";
import { formatResidentResult, runResidentLifecycleAction, runWorkspacesQuery } from "../lib/resident-tools.js";
import { __testing } from "../lib/index.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const teams = [
	{ name: "demo", workspace: "/w", policy: { writer: "coordinator" }, roles: [
		{ role: "coordinator", current: "session-coord", pending: null, history: [] },
		{ role: "worker-a", current: "session-worker-a", pending: null, history: [] },
		{ role: "worker-b", current: null, pending: null, history: [] },
	] },
];
const policy = { get: () => ({ teams }) };
const writerGate = __testing.writerGate;

// 1) summon argument validation (create only; team/role accepted; other actions refused with roster pointer)
{
	const cwd = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", cwd: "/tmp/x" });
	const pathArg = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", path: "/tmp/x" });
	const sid = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", sessionId: "session-x" });
	const withTeam = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", team: "demo" });
	const withRoleNoTeam = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", role: "worker" });
	const teamWithRole = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", team: "demo", role: "worker-a" });
	const missingWs = validateSummonArgs({ action: "create", name: "lint" });
	const badName = validateSummonArgs({ action: "create", name: "Bad Name", workspaceId: "ws-b" });
	const halfModel = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", provider: "p" });
	const good = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", preset: "standard", provider: "p", model: "m" });
	const listAction = validateSummonArgs({ action: "list" });
	const assignAction = validateSummonArgs({ action: "assign", name: "lint", team: "demo" });
	const workspacesAction = validateSummonArgs({ action: "workspaces" });
	check("t171-summon-args: summon 只有 create；create 接受现有 workspaceId+name 与可选 team/role（role 默认=name，role 不能脱离 team）；拒绝 cwd/path/sessionId 等；list/assign/workspaces 均 invalid-action 并指向 roster",
		cwd.error?.code === "invalid-args" && pathArg.error?.code === "invalid-args" && sid.error?.code === "invalid-args"
			&& withTeam.value?.team === "demo" && withTeam.value?.role === "lint"
			&& withRoleNoTeam.error?.code === "invalid-args"
			&& teamWithRole.value?.team === "demo" && teamWithRole.value?.role === "worker-a"
			&& missingWs.error?.code === "workspace-required" && badName.error?.code === "invalid-args" && halfModel.error?.code === "invalid-args"
			&& good.value?.name === "lint" && good.value?.provider === "p"
			&& listAction.error?.code === "invalid-action" && listAction.error.message.includes("team_agency_roster")
			&& assignAction.error?.code === "invalid-action" && workspacesAction.error?.code === "invalid-action"
			&& SUMMON_ACTIONS.join(",") === "create" && SUMMON_TOOL_PARAMETERS.action.enum.join(",") === "create");
}
// 2) confirm bridge: only human "确认" returns true; missing service/cancel false; preview detail rendered
{
	let asked = null;
	const ctxConfirm = { get: () => ({ ask: async (payload) => { asked = payload; return { answers: [{ id: "team-summon", selected: ["确认"] }] }; } }) };
	const yes = await buildSummonConfirm(ctxConfirm, { agent: { id: "coord" } })({ action: "create", name: "lint", workspaceId: "ws-b", mainDirectory: "/w/b", resources: ["/r1"], permission: { sandbox: "workspace-write", approval: "ask" }, model: { provider: "p", model: "m" }, preset: "standard" });
	const ctxNo = { get: () => undefined };
	const no = await buildSummonConfirm(ctxNo, {})({ action: "create" });
	const ctxCancel = { get: () => ({ ask: async () => ({ answers: [{ id: "team-summon", selected: ["取消"] }] }) }) };
	const cancel = await buildSummonConfirm(ctxCancel, {})({ action: "create" });
	const askedText = `${asked?.questions?.[0]?.question ?? ""}\n${asked?.questions?.[0]?.detail ?? ""}`;
	check("t171-summon-confirm-bridge: confirm(preview) 只有明确选「确认」才 true；无 userQuestions/取消均 false；预览含 workspace/目录/resources/permission/model",
		yes === true && no === false && cancel === false && askedText.includes("ws-b") && askedText.includes("/w/b") && askedText.includes("workspace-write + ask") && askedText.includes("p/m"));
}
// 3) workspace discovery moved to roster: read-only registry.list, default current, scope=all needs confirm, pagination
{
	const workspaces = [
		{ id: "ws-a", title: "A", path: "/w/a" },
		{ id: "ws-b", title: "B", path: "/w/b" },
		{ id: "ws-c", title: "C", path: "/w/c" },
	];
	let listCalls = 0;
	const registry = { list: () => { listCalls += 1; return workspaces; }, resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? registry : undefined };
	const exec = { agent: { id: "s" } };
	const current = await runWorkspacesQuery({ args: { action: "workspaces" }, ctx, exec, confirm: async () => true });
	const denied = await runWorkspacesQuery({ args: { action: "workspaces", scope: "all" }, ctx, exec, confirm: async () => false });
	const all = await runWorkspacesQuery({ args: { action: "workspaces", scope: "all", limit: 2, cursor: 1 }, ctx, exec, confirm: async () => true });
	const currentText = formatResidentResult(current);
	check("t171-roster-workspaces: roster workspaces 只读 registry.list；默认仅当前工作区；scope=all 需确认否则拒绝；分页 limit/cursor；输出 workspaceId/title/mainDirectory",
		listCalls === 3 && current.ok === true && current.items.length === 1 && current.items[0].workspaceId === "ws-a"
			&& denied.ok === false && denied.error.code === "confirmation-denied"
			&& all.ok === true && all.items.length === 2 && all.total === 3 && all.nextCursor === null
			&& currentText.includes("workspaceId=ws-a") && currentText.includes("/w/a"));
}
// 4) resident list/get/retire/resume/remove under roster (stub lifecycle; bindings from roster show up)
{
	const calls = [];
	const records = [
		{ id: "team-agency-resident-lint", name: "lint", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin" },
		{ id: "team-agency-resident-doc", name: "doc", workspaceId: "ws-b", desired: "active", actual: "live", owner: "plugin" },
	];
	const lifecycle = {
		listResidents: () => records,
		resolveResident: (name) => records.find((r) => r.name === name)?.id,
		retireResident: async (args, exec, confirm) => { calls.push(["retire", args]); const ok = await confirm({ action: "retire", name: args.name ?? records[0].name, desired: "active" }); if (!ok) { const e = new Error("用户拒绝"); e.code = "confirmation-denied"; throw e; } return { ...records[0], ...args, desired: "retired" }; },
		resumeResident: async (args, exec, confirm) => { calls.push(["resume", args]); return { ...records[0], ...args, desired: "active", actual: "idle" }; },
		removeResident: async (args, exec, confirm) => { calls.push(["remove", args]); return { name: args.name ?? records[0].name, removed: true }; },
	};
	const workspaceRegistry = { list: () => [{ id: "ws-a", path: "/w/a" }, { id: "ws-b", path: "/w/b" }], resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? workspaceRegistry : undefined };
	const exec = { agent: { id: "s" } };
	const policyBound = { get: () => ({ teams: [{ name: "demo", policy: { writer: "coordinator" }, roles: [{ role: "worker-a", current: records[0].id, history: [] }, { role: "coordinator", current: "session-coord", history: [] }] }] }) };
	const listCurrent = await runResidentLifecycleAction({ args: { action: "resident-list" }, ctx, policy: policyBound, lifecycle, exec });
	const listProfileDenied = await runResidentLifecycleAction({ args: { action: "resident-list", scope: "profile" }, ctx, policy: policyBound, lifecycle, exec, confirm: async () => false });
	const listProfile = await runResidentLifecycleAction({ args: { action: "resident-list", scope: "profile" }, ctx, policy: policyBound, lifecycle, exec, confirm: async () => true });
	const listByWorkspace = await runResidentLifecycleAction({ args: { action: "resident-list", workspaceId: "ws-b" }, ctx, policy: policyBound, lifecycle, exec, confirm: async () => true });
	const got = await runResidentLifecycleAction({ args: { action: "resident-get", name: "lint" }, ctx, policy: policyBound, lifecycle, exec });
	const gotCrossDenied = await runResidentLifecycleAction({ args: { action: "resident-get", name: "doc" }, ctx, policy: policyBound, lifecycle, exec });
	const gotCrossProfile = await runResidentLifecycleAction({ args: { action: "resident-get", name: "doc", scope: "profile" }, ctx, policy: policyBound, lifecycle, exec, confirm: async () => true });
	const gotByWorkspace = await runResidentLifecycleAction({ args: { action: "resident-get", name: "doc", workspaceId: "ws-b" }, ctx, policy: policyBound, lifecycle, exec, confirm: async () => true });
	const retired = await runResidentLifecycleAction({ args: { action: "resident-retire", name: "lint" }, ctx, policy, lifecycle, exec, confirm: async () => true });
	const denied = await runResidentLifecycleAction({ args: { action: "resident-retire", name: "lint" }, ctx, policy, lifecycle, exec, confirm: async () => false });
	const resumed = await runResidentLifecycleAction({ args: { action: "resident-resume", sessionId: records[0].id }, ctx, policy, lifecycle, exec, confirm: async () => true });
	const removed = await runResidentLifecycleAction({ args: { action: "resident-remove", name: "doc" }, ctx, policy, lifecycle, exec, confirm: async () => true });
	const listText = formatResidentResult(listCurrent);
	const removedText = formatResidentResult(removed);
	check("t171-roster-resident: resident-list/get 默认当前工作区、跨区 scope=profile 需确认或指定 workspaceId；list/get 显示 team/role 绑定；retire/resume/remove 经 lifecycle 并需确认；remove 文案说明只清登记不删 session",
		listCurrent.ok === true && listCurrent.items.length === 1 && listCurrent.items[0].name === "lint" && listCurrent.items[0].team === "demo" && listCurrent.items[0].role === "worker-a"
			&& listProfileDenied.ok === false && listProfileDenied.error.code === "confirmation-denied"
			&& listProfile.ok === true && listProfile.items.length === 2
			&& listByWorkspace.ok === true && listByWorkspace.items.length === 1 && listByWorkspace.items[0].name === "doc"
			&& got.ok === true && got.record.name === "lint"
			&& gotCrossDenied.ok === false && gotCrossDenied.error.code === "scope-denied" && gotCrossDenied.error.message.includes("scope=profile") && gotCrossDenied.error.message.includes("workspaceId") && gotCrossDenied.error.message.includes("team_agency_roster action=get")
			&& gotCrossProfile.ok === true && gotCrossProfile.record.name === "doc"
			&& gotByWorkspace.ok === true && gotByWorkspace.record.name === "doc"
			&& retired.ok === true && retired.record.desired === "retired"
			&& denied.ok === false && denied.error.code === "confirmation-denied"
			&& resumed.ok === true && resumed.record.desired === "active"
			&& removed.ok === true && removedText.includes("不删除") && removedText.includes("resident 成功")
			&& listText.includes("name=lint") && listText.includes("team=demo") && listText.includes("role=worker-a")
			&& calls.some(([name, args]) => name === "retire" && args.name === "lint")
			&& calls.some(([name, args]) => name === "resume" && args.sessionId === records[0].id)
			&& calls.some(([name, args]) => name === "remove" && args.name === "doc"));
	// still-member guard: a resident bound to a team role cannot be retired/removed directly
	const boundCalls = [];
	const boundLifecycle = { ...lifecycle, retireResident: async (args) => { boundCalls.push(args); return { name: args.name, desired: "retired" }; }, removeResident: async (args) => { boundCalls.push(args); return { removed: true }; } };
	const boundPolicy = { get: () => ({ teams: [{ name: "demo", policy: { writer: "coordinator" }, roles: [{ role: "worker-a", current: records[0].id, history: [] }, { role: "coordinator", current: "session-coord", history: [] }] }] }) };
	const blockRetire = await runResidentLifecycleAction({ args: { action: "resident-retire", name: "lint" }, ctx, policy: boundPolicy, lifecycle: boundLifecycle, exec, confirm: async () => true });
	const blockRemove = await runResidentLifecycleAction({ args: { action: "resident-remove", name: "lint" }, ctx, policy: boundPolicy, lifecycle: boundLifecycle, exec, confirm: async () => true });
	check("t171-resident-still-member: 仍是团队角色现任的 resident 拒绝 resident-retire / resident-remove（code still-member，指路 unassign/retire 角色），lifecycle 零调用、零半成品",
		blockRetire.ok === false && blockRetire.error.code === "still-member" && blockRetire.error.message.includes("action=unassign") && blockRetire.error.message.includes("demo") && blockRetire.error.message.includes("worker-a")
			&& blockRemove.ok === false && blockRemove.error.code === "still-member" && boundCalls.length === 0);
	// empty list message points team members to roster get and cross-workspace resident lookup to scope/workspaceId
	const emptyLifecycle = { listResidents: () => [] };
	const empty = await runResidentLifecycleAction({ args: { action: "resident-list" }, ctx, policy, lifecycle: emptyLifecycle, exec });
	const emptyText = formatResidentResult(empty);
	check("t171-resident-empty-hint: 当前工作区无 resident 时明确说「当前工作区 ws-a 无 resident」，并提示找团队成员用 team_agency_roster action=get、其它工作区用 scope=profile（会确认）或指定 workspaceId",
		empty.ok === true && empty.items.length === 0 && emptyText.includes("当前工作区 ws-a 无 resident") && emptyText.includes("team_agency_roster action=get") && emptyText.includes("scope=profile") && emptyText.includes("workspaceId"));
}
// 5) summon create: stub lifecycle; create with team/role writes roster through controlled path, pre-checks gate/role, rolls back on roster-write failure
{
	const teamSeed = __testing.applyTeamUpsert([], { name: "alpha", workspace: "/w", now: 1, coordinator: "session-coord" }).team;
	const makePolicy = (initialTeams = [teamSeed]) => {
		let view = { teams: JSON.parse(JSON.stringify(initialTeams)), pairs: [] };
		let failNext = false;
		return {
			get: () => view,
			transact: async (_rev, mutate) => { if (failNext) { const e = new Error("simulated roster write failure"); e.code = "write-failed"; throw e; } const draft = JSON.parse(JSON.stringify(view)); mutate(draft); view = draft; return { view }; },
			failWrites: () => { failNext = true; },
			view: () => view,
		};
	};
	const calls = [];
	const lifecycle = {
		createResident: async (args, exec, confirm, options) => {
			calls.push(["create", args, options]);
			const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" });
			if (!ok) { const e = new Error("用户拒绝"); e.code = "confirmation-denied"; throw e; }
			return { id: "team-agency-resident-new", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" };
		},
		retireResident: async (args) => { calls.push(["retire", args]); return { id: "team-agency-resident-new", name: args.name, desired: "retired" }; },
		removeResident: async (args) => { calls.push(["remove", args]); return { removed: true }; },
	};
	let syncCalls = 0; const mirrorCalls = [];
	const roster = { writerGate, sections: { sync: () => { syncCalls += 1; } }, writeRosterMirror: async (team) => { mirrorCalls.push(team.workspace); return { ok: true }; } };
	const execCoord = { agent: { id: "session-coord" } };
	const execOther = { agent: { id: "session-intruder" } };
	// 5a: create without team = no roster write
	const p0 = makePolicy();
	let createCount = 0;
	const lc0 = { ...lifecycle, createResident: async (args, exec, confirm, options) => { createCount += 1; calls.push(["create", args, options]); const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, desired: "active" }); if (!ok) { const e = new Error("用户拒绝"); e.code = "confirmation-denied"; throw e; } return { id: "team-agency-resident-solo", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" }; } };
	const solo = await runSummonAction({ args: { action: "create", name: "solo", workspaceId: "ws-a" }, policy: p0, lifecycle: lc0, exec: execCoord, confirm: async () => true, roster });
	const deniedCreate = await runSummonAction({ args: { action: "create", name: "nope", workspaceId: "ws-a" }, policy: p0, lifecycle: lc0, exec: execCoord, confirm: async () => false, roster });
	// 5b: create with team/role success
	const p1 = makePolicy();
	const created = await runSummonAction({ args: { action: "create", name: "new", workspaceId: "ws-a", team: "alpha", role: "worker" }, policy: p1, lifecycle, exec: execCoord, confirm: async () => true, roster });
	const alpha = p1.view().teams[0];
	const workerRole = alpha.roles.find((r) => r.role === "worker");
	const createdText = formatSummonResult(created);
	// 5c: non-coordinator denied BEFORE createResident
	const p2 = makePolicy();
	const beforeCalls = calls.length;
	const foreign = await runSummonAction({ args: { action: "create", name: "new2", workspaceId: "ws-a", team: "alpha", role: "worker" }, policy: p2, lifecycle, exec: execOther, confirm: async () => true, roster });
	const callsAfterForeign = calls.length;
	// 5d: occupied role denied BEFORE createResident
	const p3 = makePolicy();
	const occupiedLifecycle = { ...lifecycle, createResident: async (args, exec, confirm, options) => { calls.push(["create-occupied", args, options]); return { id: "x", name: args.name, desired: "active" }; } };
	const callsBeforeOccupied = calls.length;
	const occupied = await runSummonAction({ args: { action: "create", name: "new3", workspaceId: "ws-a", team: "alpha", role: "coordinator" }, policy: p3, lifecycle: occupiedLifecycle, exec: execCoord, confirm: async () => true, roster });
	// 5e: unknown team denied BEFORE createResident
	const unknownTeam = await runSummonAction({ args: { action: "create", name: "new4", workspaceId: "ws-a", team: "ghost", role: "worker" }, policy: p3, lifecycle: occupiedLifecycle, exec: execCoord, confirm: async () => true, roster });
	const callsBeforeRollback = calls.length;
	// 5f: roster write failure rolls back the created resident
	const p4 = makePolicy();
	p4.failWrites();
	const failed = await runSummonAction({ args: { action: "create", name: "new5", workspaceId: "ws-a", team: "alpha", role: "worker" }, policy: p4, lifecycle, exec: execCoord, confirm: async () => true, roster });
	const rollbackCalls = calls.slice(callsBeforeRollback);
	check("t171-summon-create-team: 不指定 team=无队（不写 roster）；指定 team 必须已存在、调用者=现任 coordinator、role 空缺；成功后经受控路径写入 roster 对应角色（resident 独立身份、不迁移 pairs/信任）、同步 sections 与镜像；写失败回滚清理不留半成品",
		solo.ok === true && solo.record.team === null && p0.view().teams[0].roles.length === 1 && createCount === 2 && deniedCreate.ok === false && deniedCreate.error.code === "confirmation-denied"
			&& created.ok === true && workerRole !== undefined && workerRole.current === "team-agency-resident-new" && workerRole.history.some((h) => h.session === "team-agency-resident-new" && typeof h.note === "string" && h.note.includes("受控名册路径"))
			&& created.record.team === "alpha" && created.record.role === "worker" && createdText.includes("已入队") && createdText.includes("未迁移 pairs/信任")
			&& alpha.pairs === undefined && p1.view().pairs.length === 0 && syncCalls === 1 && mirrorCalls.length === 1
			&& foreign.ok === false && (foreign.error.code === "write-denied" || foreign.error.code === "not-coordinator") && callsAfterForeign === beforeCalls
			&& occupied.ok === false && occupied.error.code === "role-occupied" && !calls.slice(callsBeforeOccupied).some(([n]) => n === "create-occupied")
			&& unknownTeam.ok === false && unknownTeam.error.code === "team-not-found"
			&& failed.ok === false && failed.error.code === "roster-write-failed" && failed.error.message.includes("已回滚")
			&& rollbackCalls.some(([n, args]) => n === "retire" && args.name === "new5") && rollbackCalls.some(([n, args]) => n === "remove" && args.name === "new5"));
}
// 6) recover revive-batch: non-member read-only, authorized one confirm + per-item results, role filter, live skipped, 0-item reason/counts
{
	const members = [
		{ team: "demo", role: "coordinator", id: "session-coord", actual: "dead", desired: "active" },
		{ team: "demo", role: "worker-a", id: "session-worker-a", actual: "dead", desired: "active" },
		{ team: "demo", role: "worker-b", id: "session-worker-b", actual: "live", desired: "active" },
		{ team: "demo", role: "worker-a", id: "session-former", actual: "dead", desired: "active" },
	];
	const calls = [];
	const lifecycle = {
		listMembers: () => members,
		resumeMember: async (req, exec, confirm) => { calls.push(["resumeMember", req]); return { id: req.sessionId, actual: "idle" }; },
		setMemberAuto: async (req, exec, confirm) => { calls.push(["setMemberAuto", req]); return { ...req, autoRevive: req.enabled }; },
	};
	let previews = [];
	const readOnly = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo" }, policy, lifecycle, exec: { agent: { id: "session-outsider" } }, confirm: async (p) => { previews.push(p); return true; } });
	const callsAfterReadOnly = calls.length;
	const authorized = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async (p) => { previews.push(p); return true; } });
	const autoBatch = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo", mode: "auto", roles: ["worker-a"] }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => true });
	const deniedBatch = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => false });
	const zeroText = formatRecoverShellResult({ ok: true, readOnly: false, mode: "resume", results: [], candidates: [], message: "没有符合条件的 dead 现任成员。计数：生命周期成员 4 条 / 当前角色现任 3 人（其中已活 1 人、dead 现任 2 人、最终候选 0 人）。" });
	check("t171-recover-revive-batch: 非现任成员只读候选不恢复；现任成员一次批次确认后逐项 resumeMember（只当前 dead 现任，跳过 live/前任）；mode=auto 调 setMemberAuto(enabled:true)；拒绝确认零调用；0 项时输出原因/计数",
		readOnly.ok === true && readOnly.readOnly === true && readOnly.candidates.length === 2 && callsAfterReadOnly === 0 && authorized.ok === true && authorized.results.length === 2 && authorized.results.every((r) => r.ok === true) && calls.filter(([n]) => n === "resumeMember").length === 2 && autoBatch.ok === true && calls.some(([n, req]) => n === "setMemberAuto" && req.role === "worker-a" && req.sessionId === "session-worker-a" && req.enabled === true) && deniedBatch.error?.code === "confirmation-denied" && previews.length === 1 && previews[0].action === "revive-batch"
			&& zeroText.includes("0 项") && zeroText.includes("没有符合条件的 dead") && zeroText.includes("计数"));
}
// 7) recover auto: query exact filter, enable/disable via setMemberAuto, non-member denied
{
	const members = [
		{ team: "demo", role: "worker-a", id: "session-worker-a", actual: "idle", autoRevive: false },
		{ team: "demo", role: "coordinator", id: "session-coord", actual: "idle", autoRevive: true },
	];
	const calls = [];
	const lifecycle = { listMembers: () => members, setMemberAuto: async (req, exec, confirm) => { calls.push(req); return { ...req, autoRevive: req.enabled }; } };
	const query = await runRecoverShellAction({ action: "auto", args: { team: "demo", role: "worker-a" }, policy, lifecycle, exec: { agent: { id: "session-coord" } } });
	const denied = await runRecoverShellAction({ action: "auto", args: { team: "demo", mode: "enable", role: "worker-a", sessionId: "session-worker-a" }, policy, lifecycle, exec: { agent: { id: "session-outsider" } }, confirm: async () => true });
	const enabled = await runRecoverShellAction({ action: "auto", args: { team: "demo", mode: "enable", role: "worker-a", sessionId: "session-worker-a" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => true });
	const disabled = await runRecoverShellAction({ action: "auto", args: { team: "demo", mode: "disable", role: "worker-a", sessionId: "session-worker-a" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => true });
	check("t171-recover-auto: auto 默认 query 按 role 精确过滤；enable/disable 精确 role+sessionId 经 setMemberAuto；非成员 enable 被 permission-denied 拒绝", query.ok === true && query.members.length === 1 && query.members[0].id === "session-worker-a" && denied.error?.code === "permission-denied" && enabled.ok === true && enabled.mode === "enable" && disabled.ok === true && disabled.mode === "disable" && calls.length === 2 && calls[0].enabled === true && calls[1].enabled === false && AUTO_MODES.join(",") === "query,enable,disable");
}
// 8) recover gc: closed scope, required expectedRevision, preview+confirm+apply, unsupported
{
	const calls = [];
	const lifecycle = {
		gcPreview: async ({ scope }) => { calls.push(["preview", scope]); return { summary: `可清理 ${scope}`, candidates: [{ id: "x" }] }; },
		gcApply: async (req) => { calls.push(["apply", req]); return { removed: 1 }; },
	};
	const badScope = await runRecoverShellAction({ action: "gc", args: { team: "demo", scope: "everything", expectedRevision: "r1" }, policy, lifecycle });
	const missingRev = await runRecoverShellAction({ action: "gc", args: { team: "demo", scope: "expired" }, policy, lifecycle });
	const denied = await runRecoverShellAction({ action: "gc", args: { team: "demo", scope: "expired", expectedRevision: "r1" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => false });
	const applied = await runRecoverShellAction({ action: "gc", args: { team: "demo", scope: "expired", expectedRevision: "r1" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async (p) => p.action === "gc" && p.expectedRevision === "r1" });
	const unsupported = await runRecoverShellAction({ action: "gc", args: { team: "demo", scope: "expired", expectedRevision: "r1" }, policy, lifecycle: {}, exec: { agent: { id: "session-coord" } } });
	check("t171-recover-gc: scope 闭集/expectedRevision 必填；先 gcPreview 再确认后 gcApply（带 scope/expectedRevision）；拒绝确认不 apply；未接 GC 接口报 unsupported", badScope.error?.code === "invalid-args" && missingRev.error?.code === "invalid-args" && denied.error?.code === "confirmation-denied" && applied.ok === true && applied.result?.removed === 1 && calls.filter(([n]) => n === "apply").length === 1 && calls.find(([n]) => n === "apply")?.[1]?.expectedRevision === "r1" && unsupported.error?.code === "unsupported" && GC_SCOPES.join(",") === "expired,consents,forensics,lifecycle" && formatRecoverShellResult(applied).includes("恢复操作完成"));
}
// 9) R2-3: live-external is a live member; deleted members are never dead candidates; 0-candidate batch explains counts
{
	const members = [
		{ team: "demo", role: "coordinator", id: "session-coord", actual: "live-external", desired: "active" },
		{ team: "demo", role: "worker-a", id: "session-worker-a", actual: "offline", desired: "deleted" },
	];
	let resumeCalls = 0;
	let confirmCalls = 0;
	const lifecycle = { listMembers: () => members, resumeMember: async () => { resumeCalls += 1; return { ok: true }; } };
	const batch = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => { confirmCalls += 1; return true; } });
	check("t171-recover-dead-predicate: live-external 视为活、deleted 排除；revive-batch 候选为空、不弹框不恢复，且 message 给出原因/计数；offline/retrying/blocked 才是 dead 候选",
		isDeadCandidate({ desired: "active", actual: "live-external" }) === false && isDeadCandidate({ desired: "deleted", actual: "offline" }) === false && isDeadCandidate({ desired: "retired", actual: "offline" }) === false && isDeadCandidate({ desired: "active", actual: "offline" }) === true && isDeadCandidate({ desired: "active", actual: "retrying" }) === true && isDeadCandidate({ desired: "active", actual: "blocked" }) === true
			&& batch.ok === true && batch.candidates.length === 0 && batch.results.length === 0 && batch.message.includes("没有符合条件的 dead") && batch.message.includes("计数") && batch.message.includes("最终候选 0 人") && resumeCalls === 0 && confirmCalls === 0);
}
// 10) t-87 invalid args text + resident row template under roster
{
	const records = [{ id: "team-agency-resident-lint", name: "lint", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin", error: "offline-once", nextAt: 123 }];
	const lifecycle = { listResidents: () => records };
	const registry = { list: () => [{ id: "ws-a", title: "A", path: "/w/a" }], resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? registry : undefined };
	const tool = createSummonToolDefinition({ ctx, policy, lifecycle, confirm: async () => true });
	const invalid = await tool.execute({ action: "create", name: "lint", workspaceId: "ws-a", cwd: "/tmp/x" }, { agent: { id: "s" }, signal: new AbortController().signal });
	const invalidDirect = await runSummonAction({ args: { action: "create", name: "lint", workspaceId: "ws-a", permission: "workspace-write" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const invalidText = formatSummonResult(invalidDirect);
	check("t171-summon-invalid-args-text: 非法参数返回 {ok:false,error:{code,message}}，输出 [invalid-args] + 具体原因（不再 [error]：未知错误）", invalidDirect.ok === false && invalidDirect.error?.code === "invalid-args" && invalidDirect.error?.message?.includes("permission") === true && invalidText.includes("[invalid-args]") && invalidText.includes("permission") && !invalidText.includes("未知错误") && String(invalid).includes("[invalid-args]") && String(invalid).includes("cwd") && !String(invalid).includes("[error]"));
	const listed = await runResidentLifecycleAction({ args: { action: "resident-list" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const listedText = formatResidentResult(listed);
	check("t171-resident-list-template: resident-list 按 resident 行模板输出（name/id/workspaceId/team/role/desired/actual/owner/error/nextAt），保留总计/分页语义",
		listed.ok === true && listed.kind === "residents" && listed.total === 1 && listed.nextCursor === null
			&& listedText.includes("本页 1 条 / 总计 1 条") && listedText.includes("name=lint") && listedText.includes("id=team-agency-resident-lint")
			&& listedText.includes("workspaceId=ws-a") && listedText.includes("team=（无队）") && listedText.includes("role=（无）")
			&& listedText.includes("desired=active") && listedText.includes("actual=idle") && listedText.includes("owner=plugin")
			&& listedText.includes("error=offline-once") && listedText.includes("nextAt=123") && !listedText.includes("未知错误"));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF6 SHELL TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
