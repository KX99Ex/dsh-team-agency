// 0.10.2 v2 team_agency_summon (create): create a plain host root session.
//
// It uses ONLY the host agents.create (with agentPresets.mount setup and the
// workspace resolved from an existing workspaceId); it never writes lifecycle
// residents/intents/grants and never touches policy.json. Optional team+role
// binds the new session through team-core setRole (coordinator-only, vacant
// role, coordinator role protected). If binding fails after the host session
// exists, the session is NOT deleted: the result reports created-unbound with
// the already-created session id.

import path from "node:path";

function fail(code, message, extra = {}) {
	return { ok: false, ...extra, error: { code, message } };
}

export function validateSummonV2Args(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "summon 参数必须是对象。" } };
	const action = typeof args.action === "string" ? args.action : "";
	if (action !== "create") return { error: { code: "invalid-action", message: "team_agency_summon 只有 create 一个动作（action=create）。" } };
	const allowed = new Set(["action", "name", "workspaceId", "preset", "provider", "model", "team", "role"]);
	const unknown = Object.keys(args).filter((key) => !allowed.has(key));
	if (unknown.length > 0) return { error: { code: "invalid-args", message: `summon create 只接受 name、workspaceId、preset?、provider+model?、team?+role?；不接受字段（含 instructions/lifecycle/resident 字段）：${unknown.join("、")}。` } };
	if (typeof args.name !== "string" || args.name.trim() === "" || args.name.length > 200) return { error: { code: "invalid-args", message: "summon create 需要 name（非空字符串，≤200 字符；用作会话标题）。" } };
	if (typeof args.workspaceId !== "string" || args.workspaceId.trim() === "") return { error: { code: "workspace-required", message: "summon create 需要现有 workspaceId（不接受 cwd/path；工作区由宿主 workspaceRegistry 解析）。" } };
	if (args.preset !== undefined && (typeof args.preset !== "string" || args.preset.trim() === "")) return { error: { code: "invalid-args", message: "preset 必须是非空字符串。" } };
	const hasProvider = args.provider !== undefined && args.provider !== null && args.provider !== "";
	const hasModel = args.model !== undefined && args.model !== null && args.model !== "";
	if (hasProvider !== hasModel) return { error: { code: "invalid-args", message: "provider 与 model 必须同时给（完整 provider+model），不能只给一个。" } };
	if (hasProvider && (typeof args.provider !== "string" || args.provider.trim() === "" || typeof args.model !== "string" || args.model.trim() === "")) return { error: { code: "invalid-args", message: "provider 与 model 必须是非空字符串。" } };
	const hasTeam = args.team !== undefined && args.team !== null && args.team !== "";
	const hasRole = args.role !== undefined && args.role !== null && args.role !== "";
	if (hasRole && !hasTeam) return { error: { code: "invalid-args", message: "role 只能与 team 一起给。" } };
	if (hasTeam && (typeof args.team !== "string" || args.team.trim() === "")) return { error: { code: "invalid-args", message: "team 必须是非空团队名字符串。" } };
	if (hasRole && (typeof args.role !== "string" || args.role.trim() === "")) return { error: { code: "invalid-args", message: "role 必须是非空角色名字符串。" } };
	const name = args.name.trim();
	const team = hasTeam ? args.team.trim() : undefined;
	// Old summon defaulted role to name when team was given; keep that for
	// compatibility (role must still exist in the team's roster).
	const role = team === undefined ? undefined : (hasRole ? args.role.trim() : name);
	return {
		value: {
			name,
			workspaceId: args.workspaceId.trim(),
			...(args.preset !== undefined ? { preset: args.preset.trim() } : {}),
			...(hasProvider ? { provider: args.provider.trim(), model: args.model.trim() } : {}),
			...(team === undefined ? {} : { team, role }),
		},
	};
}

function resolveWorkspace(registry, workspaceId) {
	if (registry === undefined || registry === null || typeof registry.get !== "function") {
		throw Object.assign(new Error("宿主 workspaceRegistry 服务不可用，无法按 workspaceId 解析工作区"), { code: "workspace-service-unavailable" });
	}
	let ws;
	try {
		ws = registry.get(workspaceId);
	} catch (error) {
		throw Object.assign(new Error(`读取工作区失败：${error?.message ?? error}`), { code: "workspace-unavailable" });
	}
	if (ws === undefined || ws === null) throw Object.assign(new Error(`工作区不存在：${workspaceId}`), { code: "workspace-not-found" });
	let cwd = null;
	const envId = ws.defaultEnvironmentId;
	if (envId !== undefined && registry.environments && typeof registry.environments.mainDirectory === "function") {
		try { cwd = registry.environments.mainDirectory(envId); } catch { /* fall through to ws fields */ }
	}
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
		for (const candidate of [ws.mainDirectory, ws.cwd]) {
			if (typeof candidate === "string" && path.isAbsolute(candidate)) { cwd = candidate; break; }
		}
	}
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw Object.assign(new Error(`无法从 workspaceId=${workspaceId} 解析出绝对主目录`), { code: "workspace-unavailable" });
	return { ws, cwd };
}

function resolveModel(args, defaultModel) {
	if (args.provider !== undefined) return { provider: args.provider, model: args.model };
	let selection = null;
	try { selection = typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : null; } catch { selection = null; }
	const provider = selection?.provider;
	const model = selection?.model;
	if (typeof provider !== "string" || provider === "" || typeof model !== "string" || model === "") {
		throw Object.assign(new Error("未显式给 provider+model 且宿主 agentDefaultModel.currentSelection() 不可用；请给完整 provider+model"), { code: "model-required" });
	}
	const out = { provider, model };
	if (typeof selection?.reasoningEffort === "string" && selection.reasoningEffort !== "") out.reasoningEffort = selection.reasoningEffort;
	return out;
}

/**
 * Execute team_agency_summon action=create. Returns { ok, sessionId?, bound?, team?, role?, error?, created? }.
 */
export async function runSummonV2({ core, args, caller, agents, agentPresets, defaultModel, workspaceRegistry, sessionTitle, signal } = {}) {
	const validated = validateSummonV2Args(args);
	if (validated.error !== undefined) return fail(validated.error.code, validated.error.message);
	const input = validated.value;
	if (typeof caller !== "string" || caller.trim() === "") return fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。");
	if (agents === undefined || typeof agents.create !== "function") return fail("unsupported", "宿主 agents.create 不可用，无法新建会话。");
	if (agentPresets === undefined || typeof agentPresets.resolve !== "function" || typeof agentPresets.mount !== "function") return fail("unsupported", "宿主 agentPresets.resolve/mount 不可用，无法挂载 preset。");

	let wsInfo;
	try {
		wsInfo = resolveWorkspace(workspaceRegistry, input.workspaceId);
	} catch (error) {
		return fail(error?.code ?? "workspace-unavailable", String(error?.message ?? error));
	}

	let presetId;
	try {
		const resolved = await agentPresets.resolve(input.preset);
		presetId = resolved?.id;
		if (typeof presetId !== "string" || presetId === "") throw new Error("agentPresets.resolve 未返回 id");
	} catch (error) {
		return fail("preset-unavailable", `无法解析 preset（${input.preset ?? "默认"}）：${error?.message ?? error}`);
	}
	let model;
	try {
		model = resolveModel(input, defaultModel);
	} catch (error) {
		return fail(error?.code ?? "model-required", String(error?.message ?? error));
	}

	// Pre-validate binding before creating anything (zero-create on invalid args/permission/vacancy).
	let bindTeam = null;
	if (input.team !== undefined) {
		if (core === undefined || typeof core.listTeams !== "function" || typeof core.setRole !== "function") return fail("unsupported", "团队核心未注入，不能直接绑定 team/role。");
		let teams;
		try {
			teams = await core.listTeams();
		} catch (error) {
			return fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`);
		}
		const team = teams.find((entry) => entry.name === input.team);
		if (team === undefined) return fail("team-not-found", `团队不存在：${input.team}`);
		const coordinator = team.roles.find((entry) => entry.role === "coordinator");
		if (!coordinator || coordinator.current !== caller) return fail("not-coordinator", `带 team/role 绑定仅团队 ${input.team} 的现任 coordinator 可用；会话 ${caller} 不是。`);
		if (input.role === "coordinator") return fail("coordinator-protected", "不能把新会话绑定为 coordinator 角色（coordinator 不可改/不可授）。");
		const seat = team.roles.find((entry) => entry.role === input.role);
		if (seat === undefined) return fail("role-not-found", `团队 ${input.team} 不存在角色 ${input.role}。`);
		if (typeof seat.current === "string" && seat.current !== "") return fail("role-occupied", `团队 ${input.team} 的角色 ${input.role} 已有现任 ${seat.current}；新会话未创建。`);
		bindTeam = { id: team.id, name: team.name };
	}

	// Create the host session.
	let handle;
	try {
		handle = await agents.create({
			meta: { cwd: wsInfo.cwd, agentPreset: presetId },
			agentOptions: model,
			setup: async (agentCtx) => { await agentPresets.mount(agentCtx, presetId); },
			...(signal === undefined ? {} : { signal }),
		});
	} catch (error) {
		return fail("session-create-failed", `宿主 agents.create 失败：${error?.message ?? error}`);
	}
	const agent = handle?.agent ?? handle;
	const sessionId = agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id;
	if (typeof sessionId !== "string" || sessionId === "") return fail("session-create-failed", "宿主 agents.create 未返回会话 id（未创建可报告的会话）。");

	const warnings = [];
	let titleSet = false;
	try {
		if (sessionTitle !== undefined && typeof sessionTitle.rename === "function" && agent?.session !== undefined) {
			sessionTitle.rename(agent.session, input.name);
			titleSet = true;
		} else {
			warnings.push("sessionTitle.rename 不可用，标题未设置");
		}
	} catch (error) {
		warnings.push(`设置标题失败：${error?.message ?? error}`);
	}
	let workspaceAttached = false;
	try {
		if (typeof wsInfo.ws.attachSession === "function") {
			await wsInfo.ws.attachSession(sessionId);
			workspaceAttached = true;
		}
	} catch (error) {
		warnings.push(`会话已创建但挂入宿主工作区失败：${error?.message ?? error}`);
	}

	const base = {
		ok: true,
		created: true,
		sessionId,
		name: input.name,
		workspaceId: input.workspaceId,
		cwd: wsInfo.cwd,
		preset: presetId,
		model: { provider: model.provider, model: model.model, ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }) },
		titleSet,
		workspaceAttached,
		...(warnings.length > 0 ? { warnings } : {}),
	};

	if (bindTeam === null) {
		return { ...base, bound: false, team: null, role: null, message: `已创建普通会话 ${sessionId}（未绑定团队；未写 lifecycle/resident/grant）。` };
	}
	try {
		// Lock-scoped conditional bind: vacancy is re-checked atomically with the
		// write, so a seat taken while agents.create was in flight is never
		// overwritten (role-occupied -> created-unbound, session kept).
		const updated = typeof core.claimVacantRole === "function"
			? await core.claimVacantRole(bindTeam.id, input.role, sessionId, caller)
			: await core.setRole(bindTeam.id, input.role, sessionId, caller);
		return {
			...base,
			bound: true,
			team: bindTeam.name,
			role: input.role,
			message: `已创建普通会话 ${sessionId} 并绑定到团队 ${bindTeam.name} 的角色 ${input.role}（现任；未写 lifecycle/resident/grant）。`,
			teamAfter: updated,
		};
	} catch (error) {
		const cause = typeof error?.code === "string" ? error.code : "bind-failed";
		return {
			...base,
			ok: false,
			bound: false,
			team: bindTeam.name,
			role: input.role,
			error: {
				code: "created-unbound",
				cause,
				message: `会话 ${sessionId} 已创建但绑定到团队 ${bindTeam.name} 的角色 ${input.role} 失败 [${cause}]：${error?.message ?? error}。已建会话保留未删除；修复后可用 team_agency_team action=set-role 重新绑定或人工处理。`,
			},
			message: `已创建普通会话 ${sessionId}（未绑定）。`,
		};
	}
}

export function formatSummonV2Result(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const lines = [`summon 失败 [${result.error?.code ?? "error"}]：${result.error?.message ?? "未知错误"}`];
		if (result.created === true && typeof result.sessionId === "string") lines.push(`注意：会话 ${result.sessionId} 已创建并保留（未删除）${result.warnings?.length ? `；警告：${result.warnings.join("；")}` : ""}`);
		return lines.join("\n");
	}
	const lines = [`summon 成功：${result.message}`];
	lines.push(`- sessionId：${result.sessionId}；team：${result.team ?? "（无）"}；role：${result.role ?? "（无）"}；bound：${result.bound === true}`);
	lines.push(`- workspaceId：${result.workspaceId}；cwd：${result.cwd}；preset：${result.preset}；model：${result.model?.provider}/${result.model?.model}`);
	lines.push(`- 标题已设置：${result.titleSet === true}；挂入宿主工作区：${result.workspaceAttached === true}`);
	if (result.warnings?.length) lines.push(`- 警告：${result.warnings.join("；")}`);
	return lines.join("\n");
}
