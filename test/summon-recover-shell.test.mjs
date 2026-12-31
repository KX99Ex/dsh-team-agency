// F6 壳层定向测试：summon（参数/确认/工作区发现/生命周期桩）与 recover lifecycle 外壳（revive-batch/auto/gc）。
import {
	SUMMON_ACTIONS, SUMMON_TOOL_PARAMETERS, buildSummonConfirm, createSummonToolDefinition,
	formatSummonResult, runSummonAction, validateSummonArgs,
} from "../lib/summon-tools.js";
import {
	AUTO_MODES, GC_SCOPES, buildRecoverConfirm, formatRecoverShellResult, isDeadCandidate, runRecoverShellAction,
} from "../lib/recover-shell.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const teams = [
	{ name: "demo", workspace: "/w", roles: [
		{ role: "coordinator", current: "session-coord", pending: null, history: [] },
		{ role: "worker-a", current: "session-worker-a", pending: null, history: [] },
		{ role: "worker-b", current: null, pending: null, history: [] },
	] },
];
const policy = { get: () => ({ teams }) };

// 1) summon argument validation (closed fields, no workspace creation via path/cwd, complete model pair)
{
	const cwd = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", cwd: "/tmp/x" });
	const pathArg = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", path: "/tmp/x" });
	const sid = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", sessionId: "session-x" });
	const teamArg = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", team: "demo" });
	const missingWs = validateSummonArgs({ action: "create", name: "lint" });
	const badName = validateSummonArgs({ action: "create", name: "Bad Name", workspaceId: "ws-b" });
	const halfModel = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", provider: "p" });
	const good = validateSummonArgs({ action: "create", name: "lint", workspaceId: "ws-b", preset: "standard", provider: "p", model: "m" });
	const getBoth = validateSummonArgs({ action: "get", name: "lint", sessionId: "x" });
	const getNone = validateSummonArgs({ action: "get" });
	check("A81-summon-args-closed: create 拒绝 cwd/path/sessionId/team 等未授权字段；name/workspaceId 校验；provider+model 必须成对；get 只能 name 或 sessionId 二选一", cwd.error?.code === "invalid-args" && cwd.error.message.includes("workspaceId") && pathArg.error?.code === "invalid-args" && sid.error?.code === "invalid-args" && teamArg.error?.code === "invalid-args" && missingWs.error?.code === "workspace-required" && badName.error?.code === "invalid-args" && halfModel.error?.code === "invalid-args" && good.value?.name === "lint" && good.value?.provider === "p" && getBoth.error?.code === "invalid-args" && getNone.error?.code === "invalid-args");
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
	check("A81-summon-confirm-bridge: confirm(preview) 只有明确选「确认」才 true；无 userQuestions/取消均 false；预览含 workspace/目录/resources/permission/model", yes === true && no === false && cancel === false && askedText.includes("ws-b") && askedText.includes("/w/b") && askedText.includes("workspace-write + ask") && askedText.includes("p/m"));
}
// 3) workspaces: read-only registry.list, default current workspace, scope=all requires confirm; pagination
{
	const workspaces = [
		{ id: "ws-a", title: "A", path: "/w/a" },
		{ id: "ws-b", title: "B", path: "/w/b" },
		{ id: "ws-c", title: "C", path: "/w/c" },
	];
	let listCalls = 0;
	const registry = { list: () => { listCalls += 1; return workspaces; }, resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? registry : undefined };
	const current = await runSummonAction({ args: { action: "workspaces" }, ctx, policy, exec: { agent: { id: "s" } } });
	const denied = await runSummonAction({ args: { action: "workspaces", scope: "all" }, ctx, policy, confirm: async () => false, exec: { agent: { id: "s" } } });
	const all = await runSummonAction({ args: { action: "workspaces", scope: "all", limit: 2, cursor: 1 }, ctx, policy, confirm: async () => true, exec: { agent: { id: "s" } } });
	check("A81-summon-workspaces: workspaces 只读 registry.list；默认仅当前工作区；scope=all 需确认否则拒绝；分页 limit/cursor 并给 nextCursor", listCalls === 3 && current.ok === true && current.items.length === 1 && current.items[0].workspaceId === "ws-a" && denied.ok === false && denied.error.code === "confirmation-denied" && all.ok === true && all.items.length === 2 && all.total === 3 && all.nextCursor === null);
}
// 4) create/list/get/retire/resume/remove with stub lifecycle + error code normalization
{
	const calls = [];
	let confirmResult = true;
	const records = [
		{ id: "team-agency-resident-lint", name: "lint", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin" },
		{ id: "team-agency-resident-doc", name: "doc", workspaceId: "ws-b", desired: "active", actual: "live", owner: "plugin" },
	];
	const lifecycle = {
		listResidents: () => records,
		resolveResident: (name) => records.find((r) => r.name === name)?.id,
		createResident: async (args, exec, confirm) => {
			calls.push(["create", args]);
			const ok = await confirm({ action: "create", name: args.name, workspaceId: args.workspaceId, mainDirectory: "/w/a", resources: ["/r1"], permission: { sandbox: "workspace-write", approval: "ask" }, model: { provider: "p", model: "m" }, preset: "standard", desired: "active", generation: 1 });
			if (!ok) { const e = new Error("用户拒绝"); e.code = "confirmation-denied"; throw e; }
			return { id: "team-agency-resident-new", name: args.name, workspaceId: args.workspaceId, desired: "active", actual: "idle", owner: "plugin" };
		},
		retireResident: async (args, exec, confirm) => { calls.push(["retire", args]); return { ...records[0], ...args, desired: "retired" }; },
		resumeResident: async (args, exec, confirm) => { calls.push(["resume", args]); return { ...records[0], ...args, actual: "idle" }; },
		removeResident: async (args, exec, confirm) => { calls.push(["remove", args]); return { id: args.sessionId ?? "x", removed: true }; },
	};
	const workspaceRegistry = { list: () => [{ id: "ws-a", path: "/w/a" }], resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? workspaceRegistry : undefined };
	const created = await runSummonAction({ args: { action: "create", name: "new", workspaceId: "ws-a", preset: "standard", provider: "p", model: "m" }, ctx, policy, lifecycle, confirm: async () => { confirmResult = true; return true; }, exec: { agent: { id: "s" } } });
	const denied = await runSummonAction({ args: { action: "create", name: "new", workspaceId: "ws-a" }, ctx, policy, lifecycle, confirm: async () => false, exec: { agent: { id: "s" } } });
	const listCurrent = await runSummonAction({ args: { action: "list" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const listProfileDenied = await runSummonAction({ args: { action: "list", scope: "profile" }, ctx, policy, lifecycle, confirm: async () => false, exec: { agent: { id: "s" } } });
	const listProfile = await runSummonAction({ args: { action: "list", scope: "profile" }, ctx, policy, lifecycle, confirm: async () => true, exec: { agent: { id: "s" } } });
	const got = await runSummonAction({ args: { action: "get", name: "lint" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const gotCrossDenied = await runSummonAction({ args: { action: "get", name: "doc" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const gotCrossProfile = await runSummonAction({ args: { action: "get", name: "doc", scope: "profile" }, ctx, policy, lifecycle, confirm: async () => true, exec: { agent: { id: "s" } } });
	const retired = await runSummonAction({ args: { action: "retire", name: "lint" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const resumed = await runSummonAction({ args: { action: "resume", sessionId: records[0].id }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const removed = await runSummonAction({ args: { action: "remove", name: "doc" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const tool = createSummonToolDefinition({ ctx, policy, lifecycle, confirm: async () => true });
	const toolText = await tool.execute({ action: "get", name: "lint" }, { agent: { id: "s" }, signal: new AbortController().signal });
	check("A81-summon-lifecycle-shell: create/list/get/retire/resume/remove 经注入 lifecycle；get 默认当前工作区、跨区需 scope=profile+确认；scope=profile 列表需确认；create 拒绝时错误码归一化；工具 execute 输出文本", created.ok === true && created.record.id === "team-agency-resident-new" && calls.some(([name, args]) => name === "create" && args.name === "new" && args.workspaceId === "ws-a" && args.provider === "p") && denied.ok === false && denied.error.code === "confirmation-denied" && listCurrent.ok === true && listCurrent.items.length === 1 && listCurrent.items[0].name === "lint" && listProfileDenied.error?.code === "confirmation-denied" && listProfile.ok === true && listProfile.items.length === 2 && got.record.name === "lint" && gotCrossDenied.error?.code === "scope-denied" && gotCrossProfile.record?.name === "doc" && retired.record.desired === "retired" && resumed.ok === true && removed.ok === true && calls.some(([name, args]) => name === "retire" && args.name === "lint") && calls.some(([name, args]) => name === "resume" && args.sessionId === records[0].id) && calls.some(([name, args]) => name === "remove" && args.name === "doc") && tool.name === "team_agency_summon" && toolText.includes("summon 成功") && formatSummonResult(created).includes("summon 成功") && SUMMON_TOOL_PARAMETERS.action.enum.join(",") === SUMMON_ACTIONS.join(","));
}
// 5) unsupported lifecycle surface
{
	const res = await runSummonAction({ args: { action: "list" }, ctx: {}, policy, lifecycle: null, exec: { agent: { id: "s" } } });
	check("A81-summon-unsupported: lifecycle 缺失时 list/create 返回 unsupported 错误码（不抛 TypeError）", res.ok === false && res.error.code === "unsupported" && (await runSummonAction({ args: { action: "create", name: "x", workspaceId: "ws-a" }, ctx: {}, policy, lifecycle: null, exec: {} })).error.code === "unsupported");
}

// 6) recover revive-batch: non-member read-only, authorized one confirm + per-item results, role filter, live live skipped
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
	check("A81-recover-revive-batch: 非现任成员只读候选不恢复；现任成员一次批次确认后逐项 resumeMember（只当前 dead 现任，跳过 live/前任）；mode=auto 调 setMemberAuto(enabled:true)；拒绝确认零调用", readOnly.ok === true && readOnly.readOnly === true && readOnly.candidates.length === 2 && callsAfterReadOnly === 0 && authorized.ok === true && authorized.results.length === 2 && authorized.results.every((r) => r.ok === true) && calls.filter(([n]) => n === "resumeMember").length === 2 && autoBatch.ok === true && calls.some(([n, req]) => n === "setMemberAuto" && req.role === "worker-a" && req.sessionId === "session-worker-a" && req.enabled === true) && deniedBatch.error?.code === "confirmation-denied" && previews.length === 1 && previews[0].action === "revive-batch");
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
	check("A81-recover-auto: auto 默认 query 按 role 精确过滤；enable/disable 精确 role+sessionId 经 setMemberAuto；非成员 enable 被 permission-denied 拒绝", query.ok === true && query.members.length === 1 && query.members[0].id === "session-worker-a" && denied.error?.code === "permission-denied" && enabled.ok === true && enabled.mode === "enable" && disabled.ok === true && disabled.mode === "disable" && calls.length === 2 && calls[0].enabled === true && calls[1].enabled === false && AUTO_MODES.join(",") === "query,enable,disable");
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
	check("A81-recover-gc: scope 闭集/expectedRevision 必填；先 gcPreview 再确认后 gcApply（带 scope/expectedRevision）；拒绝确认不 apply；未接 GC 接口报 unsupported", badScope.error?.code === "invalid-args" && missingRev.error?.code === "invalid-args" && denied.error?.code === "confirmation-denied" && applied.ok === true && applied.result?.removed === 1 && calls.filter(([n]) => n === "apply").length === 1 && calls.find(([n]) => n === "apply")?.[1]?.expectedRevision === "r1" && unsupported.error?.code === "unsupported" && GC_SCOPES.join(",") === "expired,consents,forensics,lifecycle" && formatRecoverShellResult(applied).includes("恢复操作完成"));
}
// 9) R2-3: live-external is a live member; deleted members are never dead candidates
{
	const members = [
		{ team: "demo", role: "coordinator", id: "session-coord", actual: "live-external", desired: "active" },
		{ team: "demo", role: "worker-a", id: "session-worker-a", actual: "offline", desired: "deleted" },
	];
	let resumeCalls = 0;
	let confirmCalls = 0;
	const lifecycle = { listMembers: () => members, resumeMember: async () => { resumeCalls += 1; return { ok: true }; } };
	const batch = await runRecoverShellAction({ action: "revive-batch", args: { team: "demo" }, policy, lifecycle, exec: { agent: { id: "session-coord" } }, confirm: async () => { confirmCalls += 1; return true; } });
	check("A81-recover-dead-predicate: live-external 视为活、deleted 排除；revive-batch 候选为空、不弹框不恢复；offline/retrying/blocked 才是 dead 候选", isDeadCandidate({ desired: "active", actual: "live-external" }) === false && isDeadCandidate({ desired: "deleted", actual: "offline" }) === false && isDeadCandidate({ desired: "retired", actual: "offline" }) === false && isDeadCandidate({ desired: "active", actual: "offline" }) === true && isDeadCandidate({ desired: "active", actual: "retrying" }) === true && isDeadCandidate({ desired: "active", actual: "blocked" }) === true && batch.ok === true && batch.candidates.length === 0 && batch.results.length === 0 && batch.message.includes("没有符合条件的 dead") && resumeCalls === 0 && confirmCalls === 0);
}
// 10) t-87: invalid arguments and resident list output keep accurate code/message and resident rows
{
	const records = [{ id: "team-agency-resident-lint", name: "lint", workspaceId: "ws-a", desired: "active", actual: "idle", owner: "plugin", error: "offline-once", nextAt: 123 }];
	const lifecycle = { listResidents: () => records };
	const registry = { list: () => [{ id: "ws-a", title: "A", path: "/w/a" }], resolveBySession: () => ({ id: "ws-a" }) };
	const ctx = { get: (key) => key === "workspaceRegistry" ? registry : undefined };
	const tool = createSummonToolDefinition({ ctx, policy, lifecycle, confirm: async () => true });
	const invalid = await tool.execute({ action: "create", name: "lint", workspaceId: "ws-a", cwd: "/tmp/x" }, { agent: { id: "s" }, signal: new AbortController().signal });
	const invalidDirect = await runSummonAction({ args: { action: "create", name: "lint", workspaceId: "ws-a", permission: "workspace-write" }, ctx, policy, lifecycle, exec: { agent: { id: "s" } } });
	const invalidText = formatSummonResult(invalidDirect);
	check("A87-summon-invalid-args-text: 非法参数返回 {ok:false,error:{code,message}}，输出 [invalid-args] + 具体原因（不再 [error]：未知错误）", invalidDirect.ok === false && invalidDirect.error?.code === "invalid-args" && invalidDirect.error?.message?.includes("permission") === true && invalidText.includes("[invalid-args]") && invalidText.includes("permission") && !invalidText.includes("未知错误") && String(invalid).includes("[invalid-args]") && String(invalid).includes("cwd") && !String(invalid).includes("[error]"));
	const listed = await runSummonAction({ args: { action: "list", scope: "profile", limit: 10, cursor: 0 }, ctx, policy, lifecycle, exec: { agent: { id: "s" } }, confirm: async () => true });
	const listedText = formatSummonResult(listed);
	check("A87-summon-list-resident-template: list scope=profile 按 resident 行模板输出（name/id/workspaceId/desired/actual/owner/error/nextAt），保留总计/分页/scope 语义", listed.ok === true && listed.kind === "residents" && listed.total === 1 && listed.nextCursor === null && listedText.includes("共 1 条 / 总计 1 条") && listedText.includes("name=lint") && listedText.includes("id=team-agency-resident-lint") && listedText.includes("workspaceId=ws-a") && listedText.includes("desired=active") && listedText.includes("actual=idle") && listedText.includes("owner=plugin") && listedText.includes("error=offline-once") && listedText.includes("nextAt=123") && !listedText.includes("（无结果）"));
	const wsResult = await runSummonAction({ args: { action: "workspaces", scope: "all" }, ctx, policy, exec: { agent: { id: "s" } }, confirm: async () => true });
	const wsText = formatSummonResult(wsResult);
	const recordText = formatSummonResult({ ok: true, record: records[0] });
	check("A87-summon-row-templates: workspaces 仍按工作区模板（workspaceId/title/path，不出现 resident 字段）；record 输出与 list 同一 resident 行模板", wsResult.ok === true && wsResult.kind === "workspaces" && wsText.includes("workspaceId=ws-a") && wsText.includes("A") && wsText.includes("/w/a") && !wsText.includes("desired=") && recordText.includes("summon 成功：") && recordText.includes("name=lint") && recordText.includes("id=team-agency-resident-lint") && recordText.includes("desired=active") && recordText.includes("actual=idle") && recordText.includes("owner=plugin") && recordText.includes("error=offline-once"));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF6 SHELL TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
