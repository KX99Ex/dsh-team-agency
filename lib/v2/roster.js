// 0.10.2 v2 team_agency_roster (read-only): get + sessions.
//
// - get: a caller sees teams where they currently hold any role. With `team`
//   they see that team only if they are a current member of it.
// - sessions: coordinators only (current coordinator of any team). Lists ROOT
//   sessions (origin !== "subagent" and delegationDepth === 0), with readTitle
//   snapshots, live/cold from SessionRecord.live, recent activity best effort
//   (sessionListMetadata.lastPromptAt -> title.updatedAt -> header.createdAt),
//   case-insensitive keyword filter over title/id and cursor/limit pagination.

function fail(code, message) {
	return { ok: false, error: { code, message } };
}

function validateCommonArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "roster 参数必须是对象。" } };
	return { value: args };
}

function formatHistoryEntry(entry) {
	return `${entry.session}（${entry.from} → ${entry.until ?? "至今"}${entry.note ? `；${entry.note}` : ""}）`;
}

export async function runRosterGet({ core, args, caller } = {}) {
	const common = validateCommonArgs(args);
	if (common.error) return fail(common.error.code, common.error.message);
	const a = common.value;
	const unknown = Object.keys(a).filter((key) => !["action", "team"].includes(key));
	if (unknown.length > 0) return fail("invalid-args", `roster action=get 只接受 team；不接受字段：${unknown.join("、")}。`);
	if (typeof caller !== "string" || caller.trim() === "") return fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。");
	const teamName = a.team;
	if (teamName !== undefined && (typeof teamName !== "string" || teamName.trim() === "")) return fail("invalid-args", "team 必须是非空团队名字符串。");
	if (core === undefined || typeof core.listTeams !== "function") return fail("unsupported", "团队核心未注入。");
	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`);
	}
	const visible = (team) => Array.isArray(team.roles) && team.roles.some((role) => role.current === caller);
	if (teamName !== undefined) {
		const team = teams.find((entry) => entry.name === teamName);
		if (team === undefined) return fail("team-not-found", `团队不存在：${teamName}`);
		if (!visible(team)) return fail("scope-denied", `只能查看自己现任的团队；会话 ${caller} 不是团队 ${teamName} 的现任成员。`);
		return { ok: true, data: { teams: [team], filter: { team: teamName } } };
	}
	return { ok: true, data: { teams: teams.filter(visible), filter: {} } };
}

export function formatRosterGet(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.error !== undefined) return `roster get 失败 [${result.error.code}]：${result.error.message}`;
	const teams = result.data?.teams ?? [];
	if (teams.length === 0) return "roster get：你当前不是任何团队的现任成员（无可见团队）。";
	const lines = [];
	for (const team of teams) {
		lines.push(`团队 ${team.name}（id ${team.id}）`);
		lines.push(`  teamRoot：${team.teamRoot}`);
		lines.push(`  createdAt：${team.createdAt}；contextMode：${team.contextMode}；topology：${team.topology?.mode === "custom" ? `custom（${(team.topology.edges ?? []).map((e) => `${e.from}→${e.to}`).join("，") || "无边"}）` : "all（全通）"}`);
		if (team.contextMode === "handoff-alert" && team.contextWatch) lines.push(`  contextWatch：thresholdPercent=${team.contextWatch.thresholdPercent}，roles=${Array.isArray(team.contextWatch.roles) ? team.contextWatch.roles.join(",") : team.contextWatch.roles}`);
		lines.push("  角色：");
		for (const role of team.roles ?? []) {
			const current = typeof role.current === "string" && role.current !== "" ? role.current : null;
			lines.push(`  - ${role.role}：${current === null ? "vacant（空缺）" : `现任 ${current}`}`);
			lines.push(`      职责（duty）：${typeof role.duty === "string" && role.duty !== "" ? role.duty : "（未设置）"}`);
			const history = Array.isArray(role.history) ? role.history : [];
			lines.push(`      任期史：${history.length === 0 ? "（无）" : history.map(formatHistoryEntry).join("；")}`);
		}
	}
	return lines.join("\n");
}

function parsePagination(a) {
	const limitRaw = a.limit;
	const cursorRaw = a.cursor;
	let limit = 20;
	if (limitRaw !== undefined && limitRaw !== null) {
		if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) return { error: { code: "invalid-args", message: "limit 必须是 1–100 的整数（默认 20）。" } };
		limit = limitRaw;
	}
	let cursor = 0;
	if (cursorRaw !== undefined && cursorRaw !== null) {
		if (!Number.isInteger(cursorRaw) || cursorRaw < 0) return { error: { code: "invalid-args", message: "cursor 必须是非负整数（默认 0）。" } };
		cursor = cursorRaw;
	}
	return { limit, cursor };
}

function directTimestamp(record) {
	for (const value of [record?.lastActiveAt, record?.updatedAt, record?.lastPromptAt, record?.header?.lastActivityAt]) {
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return null;
}

async function recentActivityOf(sessionQuery, record, snapshot) {
	const direct = directTimestamp(record);
	if (direct !== null) return direct;
	if (typeof sessionQuery?.observeSession === "function") {
		let obs;
		try {
			obs = await sessionQuery.observeSession(record.header.id, { projectionMode: "all" });
			const values = obs?.projections?.values ?? {};
			const lastPromptAt = values.sessionListMetadata?.lastPromptAt;
			if (typeof lastPromptAt === "number" && Number.isFinite(lastPromptAt)) return lastPromptAt;
			const titleUpdatedAt = values.title?.updatedAt;
			if (typeof titleUpdatedAt === "number" && Number.isFinite(titleUpdatedAt)) return titleUpdatedAt;
		} catch {
			/* best effort: fall back to title snapshot / createdAt */
		} finally {
			try { obs?.[Symbol.dispose]?.(); } catch { /* lease */ }
		}
	}
	if (typeof snapshot?.updatedAt === "number" && Number.isFinite(snapshot.updatedAt)) return snapshot.updatedAt;
	if (typeof record?.header?.createdAt === "number" && Number.isFinite(record.header.createdAt)) return record.header.createdAt;
	return null;
}

function isoOf(ms) {
	return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function runRosterSessions({ core, sessionQuery, args, caller } = {}) {
	const common = validateCommonArgs(args);
	if (common.error) return fail(common.error.code, common.error.message);
	const a = common.value;
	const unknown = Object.keys(a).filter((key) => !["action", "query", "limit", "cursor"].includes(key));
	if (unknown.length > 0) return fail("invalid-args", `roster action=sessions 只接受 query、limit、cursor；不接受字段：${unknown.join("、")}。`);
	if (typeof caller !== "string" || caller.trim() === "") return fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。");
	if (a.query !== undefined && a.query !== null && typeof a.query !== "string") return fail("invalid-args", "query 必须是字符串。");
	const pagination = parsePagination(a);
	if (pagination.error) return fail(pagination.error.code, pagination.error.message);
	if (core === undefined || typeof core.listTeams !== "function") return fail("unsupported", "团队核心未注入。");
	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`);
	}
	const isCoordinator = teams.some((team) => team.roles?.some((role) => role.role === "coordinator" && role.current === caller));
	if (!isCoordinator) return fail("coordinator-only", "team_agency_roster action=sessions 仅现任 coordinator 可查（你当前不是任何团队的 coordinator）。");
	if (sessionQuery === undefined || typeof sessionQuery.listSessions !== "function") return fail("unsupported", "宿主 sessionQuery.listSessions 不可用。");

	let records;
	try {
		records = await sessionQuery.listSessions();
	} catch (error) {
		return fail("session-query-failed", `宿主 listSessions 失败：${error?.message ?? error}`);
	}
	if (!Array.isArray(records)) return fail("session-query-failed", "宿主 listSessions 返回非数组。");
	const roots = records.filter((record) => {
		const header = record?.header ?? {};
		return header.origin !== "subagent" && (header.delegationDepth ?? 0) === 0;
	});

	const enriched = [];
	for (const record of roots) {
		const id = record.header?.id;
		if (typeof id !== "string" || id === "") continue;
		let snapshot = null;
		let title = "";
		let titleError = null;
		if (typeof sessionQuery.readTitle === "function") {
			try {
				snapshot = await sessionQuery.readTitle(id);
				if (typeof snapshot === "string") title = snapshot;
				else if (snapshot !== null && typeof snapshot === "object" && typeof snapshot.title === "string") title = snapshot.title;
			} catch (error) {
				titleError = String(error?.message ?? error);
			}
		}
		const recent = await recentActivityOf(sessionQuery, record, snapshot);
		enriched.push({
			id,
			title,
			live: record.live === true,
			persisted: record.persisted === true,
			createdAt: typeof record.header?.createdAt === "number" ? record.header.createdAt : null,
			recentActivity: recent,
			recentActivityISO: isoOf(recent),
			...(titleError === null ? {} : { titleError }),
		});
	}

	const query = typeof a.query === "string" ? a.query.trim() : "";
	const needle = query.toLowerCase();
	const filtered = needle === "" ? enriched : enriched.filter((item) => item.id.toLowerCase().includes(needle) || item.title.toLowerCase().includes(needle));
	const total = filtered.length;
	const page = filtered.slice(pagination.cursor, pagination.cursor + pagination.limit);
	const nextCursor = pagination.cursor + pagination.limit < total ? pagination.cursor + pagination.limit : null;
	return {
		ok: true,
		data: { items: page, total, roots: roots.length, limit: pagination.limit, cursor: pagination.cursor, nextCursor, query },
	};
}

export function formatRosterSessions(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.error !== undefined) return `roster sessions 失败 [${result.error.code}]：${result.error.message}`;
	const data = result.data;
	const lines = [`根会话列表（共 ${data.total} 条；roots ${data.roots}；limit=${data.limit}，cursor=${data.cursor}${data.query ? `，query=${data.query}` : ""}）：`];
	if (data.items.length === 0) lines.push("- （无匹配的根会话）");
	for (const item of data.items) {
		lines.push(`- ${item.live ? "活" : "冷"} | ${item.id} | ${item.title === "" ? "（无标题）" : item.title} | 最近活动：${item.recentActivityISO ?? "未知"}（createdAt ${isoOf(item.createdAt) ?? "未知"}）`);
	}
	lines.push(data.nextCursor === null ? "（最后一页；nextCursor=null）" : `（下一页 cursor=${data.nextCursor}）`);
	return lines.join("\n");
}
