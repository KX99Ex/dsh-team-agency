// 0.10.2 v2 team_agency_status (read-only minimal status card).
//
// Teams: the caller's teams, or an explicitly named team. Shows each role's
// current session, vacant seats, and live/cold (via agents.get). Task watchdog
// and context watermark are explicit placeholders for step 3. Keeps view=compact
// (cursor pagination) and action=help (v2 help). No old pending/forensics/
// morphology/alerting rows.

export function v2HelpText() {
	return [
		"【team_agency v2 帮助 · 0.10.2 第二步 2a】",
		"数据文件：$DSH_HOME/team-agency/teams-v2.json（团队）、auth-v2.json（队外授权）；旧 policy.json 不读不写。",
		"",
		"- team_agency_send：队内按角色发送。team 必填 + role（角色名；\"*\" 为广播，仅该队现任 coordinator）或 roles[]（多选角色名，互斥）+ message。发送者身份=宿主 caller session 在该队的现任角色；不能发给自己。拓扑 all 全通 / custom 有向边；多选时不在范围/vacant/self 的目标逐个 refused(reason) 并过滤，其余合法目标继续发送（不唤醒被拒目标）。无 pairs/确认/授权；不接受 session id / resident:<name> / task / meta。冷目标自动唤醒（single-flight），恢复后重验仍在任/拓扑；失败只报错不换人。",
		"- team_agency_phone：队外按单个 sessionId 发送（+message）。授权只在新 auth-v2.json：默认拒绝；确认框四选项：允许（本次）/始终允许（记住发送方）/配对（双向免确认）/拒绝（不授予，不提供屏蔽）；无确认服务/超时/拒绝/未识别答案都拒发；旧 pairs/trustedSenders/rememberTargets/blocks 不参与。",
		"- team_agency_roster：只读。action=get（team?；成员可见自己现任的团队；列出角色、现任、vacant、任期史）；action=sessions（仅现任 coordinator；query 按标题/ID 包含匹配、limit 默认 20、cursor；列根会话：排除 subagent（origin!==\"subagent\" 且 delegationDepth===0），带标题、活/冷、最近活动）。",
		"- team_agency_team：coordinator-only 写。action=create（team 名、teamRoot、contextMode?、topology?；创建者自动为 coordinator；不接受 instructions）/ delete（需 userQuestions 人工确认；确认期变更拒绝）/ add-role / remove-role / set-role（team, role, sessionId）/ clear-role。coordinator 角色一律受保护；block-member/unblock-member 留到第三步。",
		"- team_agency_summon：action=create 新建普通宿主会话（name、workspaceId、preset? 或 provider+model?；可选 team?+role? 直接绑定——仅该队 coordinator、role 必须存在且 vacant）。只建宿主 session（标题=name、cwd 由 workspaceId 解析），不写 lifecycle/resident/grant；绑定失败保留已建会话并报告 created-unbound。",
		"- team_agency_status：只读最小状态卡（我所在/指定 team 的角色、现任、vacant、会话活/冷）；任务看门狗与上下文水位第三步接入（当前占位）；view=compact 分页（limit/cursor）；action=help。",
	].join("\n");
}

function fail(code, message) {
	return { ok: false, error: { code, message } };
}

function liveLabel(value) {
	return value === true ? "活" : value === false ? "冷" : "未知";
}

export async function runStatus({ core, args, caller, agents } = {}) {
	if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return fail("invalid-args", "status 参数必须是对象。");
	const a = args ?? {};
	const unknown = Object.keys(a).filter((key) => !["action", "team", "view", "limit", "cursor"].includes(key));
	if (unknown.length > 0) return fail("invalid-args", `status 不接受字段：${unknown.join("、")}。`);
	if (a.action !== undefined && a.action !== null && a.action !== "" && a.action !== "help") return fail("invalid-action", "status 只支持 action=help（省略 action 为只读状态卡）。");
	if (a.action === "help") return { ok: true, kind: "help", text: v2HelpText() };
	if (a.view !== undefined && a.view !== null && a.view !== "compact") return fail("invalid-args", "view 只支持 compact（省略为完整最小状态卡）。");
	if (typeof caller !== "string" || caller.trim() === "") return fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。");
	if (a.team !== undefined && a.team !== null && (typeof a.team !== "string" || a.team.trim() === "")) return fail("invalid-args", "team 必须是非空团队名字符串。");
	if (core === undefined || typeof core.listTeams !== "function") return fail("unsupported", "团队核心未注入。");
	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`);
	}
	let selected;
	if (a.team !== undefined && a.team !== null) {
		const name = a.team.trim();
		const team = teams.find((entry) => entry.name === name);
		if (team === undefined) return fail("team-not-found", `团队不存在：${name}`);
		selected = [team];
	} else {
		selected = teams.filter((team) => Array.isArray(team.roles) && team.roles.some((role) => role.current === caller));
	}
	const rows = selected.map((team) => ({
		id: team.id,
		name: team.name,
		teamRoot: team.teamRoot,
		contextMode: team.contextMode,
		topology: team.topology,
		roles: (team.roles ?? []).map((role) => {
			const current = typeof role.current === "string" && role.current !== "" ? role.current : null;
			let live = null;
			if (current !== null && typeof agents?.get === "function") {
				try { const found = agents.get(current); live = found !== undefined && found !== null; } catch { live = null; }
			}
			return { role: role.role, current, vacant: current === null, live };
		}),
	}));
	const base = {
		ok: true,
		version: "0.10.2-v2",
		teams: rows,
		placeholders: { taskWatchdog: "未接入（第三步）", contextWatermark: "未接入（第三步）" },
	};
	if (a.view === "compact") {
		const lines = [];
		for (const team of rows) {
			for (const role of team.roles) {
				lines.push(`${team.name}/${role.role}: ${role.vacant ? "vacant" : `${role.current} [${liveLabel(role.live)}]`}`);
			}
		}
		let limit = 8;
		if (a.limit !== undefined && a.limit !== null) {
			if (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > 50) return fail("invalid-args", "compact limit 必须是 1–50 的整数（默认 8）。");
			limit = a.limit;
		}
		let cursor = 0;
		if (a.cursor !== undefined && a.cursor !== null) {
			if (!Number.isInteger(a.cursor) || a.cursor < 0) return fail("invalid-args", "cursor 必须是非负整数（默认 0）。");
			cursor = a.cursor;
		}
		const total = lines.length;
		const page = lines.slice(cursor, cursor + limit);
		const nextCursor = cursor + limit < total ? cursor + limit : null;
		return { ...base, kind: "compact", data: { lines: page, total, limit, cursor, nextCursor } };
	}
	return { ...base, kind: "full" };
}

export function formatStatusResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.error !== undefined) return `status 失败 [${result.error.code}]：${result.error.message}`;
	if (result.kind === "help") return result.text;
	if (result.kind === "compact") {
		const { lines, total, limit, cursor, nextCursor } = result.data;
		return [
			`【team_agency status · compact】共 ${total} 行（limit=${limit}，cursor=${cursor}）`,
			...lines,
			nextCursor === null ? "（最后一页；nextCursor=null）" : `（下一页 cursor=${nextCursor}）`,
		].join("\n");
	}
	if (result.teams.length === 0) return "【team_agency status · v2】你当前不是任何团队的现任成员（可用 team 指定查看，或 action=help）。";
	const out = ["【team_agency status · v2】"];
	for (const team of result.teams) {
		out.push(`团队 ${team.name}（id ${team.id}）；teamRoot=${team.teamRoot}；contextMode=${team.contextMode}；topology=${team.topology?.mode ?? "?"}`);
		for (const role of team.roles) {
			out.push(`- ${role.role}：${role.vacant ? "vacant（空缺）" : `${role.current} [${liveLabel(role.live)}]`}`);
		}
		out.push("  任务看门狗：未接入（第三步）");
		out.push("  上下文水位：未接入（第三步）");
	}
	return out.join("\n");
}
