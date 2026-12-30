// F5: compact team status (pure read, bounded page) and action=help text.

import { disarmedTeamSet } from "./watchdog-disarm.js";

export const COMPACT_DEFAULT_LIMIT = 8;
export const COMPACT_MAX_LIMIT = 20;

/** Validate compact pagination args; returns {value:{limit,cursor}} or {error}. */
export function readCompactPaging(limitArg, cursorArg) {
	let limit = COMPACT_DEFAULT_LIMIT;
	if (limitArg !== undefined && limitArg !== null && limitArg !== "") {
		if (typeof limitArg !== "number" || !Number.isInteger(limitArg) || limitArg < 3 || limitArg > COMPACT_MAX_LIMIT) {
			return { error: `limit 必须是 ${3}..${COMPACT_MAX_LIMIT} 的整数（默认 ${COMPACT_DEFAULT_LIMIT}）` };
		}
		limit = limitArg;
	}
	let cursor = 0;
	if (cursorArg !== undefined && cursorArg !== null && cursorArg !== "") {
		if (typeof cursorArg !== "number" || !Number.isInteger(cursorArg) || cursorArg < 0) {
			return { error: "cursor 必须是非负整数（默认 0；从上一页的「下一页」读取）" };
		}
		cursor = cursorArg;
	}
	return { value: { limit, cursor } };
}

/** Build compact status lines without writes, session scans, log/blackboard reads, or recovery. */
export async function compactStatusLines({ policy, ctx, exec, teamName = null, limit = COMPACT_DEFAULT_LIMIT, cursor = 0 }) {
	const view = typeof policy.peek === "function" ? policy.peek() : policy.get();
	const placement = typeof policy.placementLine === "function" ? policy.placementLine() : "存储：未知";
	const teams = teamName === null ? view.teams : view.teams.filter((team) => team.name === teamName);
	if (limit < 3 || limit > COMPACT_MAX_LIMIT || !Number.isInteger(limit) || !Number.isInteger(cursor) || cursor < 0) return ["参数错误：compact 分页参数非法。"];
	let disarmed = new Set();
	try { disarmed = await disarmedTeamSet(); } catch { disarmed = new Set(); }
	const entries = [];
	if (teams.length === 0) entries.push("（无团队）");
	for (const team of teams) {
		const roles = Array.isArray(team.roles) ? team.roles : [];
		const autoRows = Array.isArray(view.watchdogs) ? view.watchdogs.filter((entry) => entry?.origin === "auto" && entry?.team === team.name) : [];
		const watchMode = disarmed.has(team.name) ? "已关闭(disarm-team)" : autoRows.length > 0 ? `自动${autoRows.length}条` : "未开启";
		entries.push(`- 团队 ${team.name} · 形态 ${team.mode ?? "sessions"} · 看门狗 ${watchMode}`);
		if (roles.length === 0) {
			entries.push("  成员：无角色");
		} else {
			const parts = roles.map((role) => {
				const current = role.current === null || role.current === undefined ? null : role.current;
				if (current === null) return `${role.role}=空缺`;
				const agent = ctx?.agents?.get?.(current);
				const state = agent === undefined ? "未运行" : "已加载";
				const pending = role.pending !== null && role.pending !== undefined ? "·pending" : "";
				return `${role.role}=${current}（${state}${pending}）`;
			});
			entries.push(`  成员：${parts.join(" · ")}`);
		}
		entries.push("  任务：未索引（紧凑卡不读黑板正文；需要明细用完整状态卡或 team_agency_team_read）");
	}
	if (cursor >= entries.length) return [placement, `（已到末页；共 ${entries.length} 条，可用 cursor=0 重新查看）`].slice(0, limit);
	const available = limit - 1;
	const remaining = entries.length - cursor;
	const needsNext = remaining > available;
	const show = Math.max(0, available - (needsNext ? 1 : 0));
	const page = entries.slice(cursor, cursor + show);
	const lines = [placement, ...page];
	if (cursor + page.length < entries.length) lines.push(`下一页：view=compact cursor=${cursor + page.length} limit=${limit}${teamName === null ? "" : ` team=${teamName}`}`);
	return lines.slice(0, limit);
}

/** Concise help text for `team_agency_status action=help [topic=...]`. */
export function helpText(topic = "") {
	const header = topic === "" ? "团队协作工具速查：" : `团队协作工具速查（topic=${topic}）：`;
	return [
		header,
		"- team_agency_status：省略 view 看八段状态卡；view=compact 看短卡（默认 ≤8 行，limit/cursor 分页，纯读不写盘）；action=forensics 看崩溃现场；action=help 看本页。",
		"- team_agency_list_sessions / export：会话列表（readIds 或 offset）与全量导出。",
		"- team_agency_send：单目标 targetSessionId 或 targets（≤8），支持 meta；task 显式台账：assign / claim / done / block / finish / notify。",
		"- 黑板：team_agency_team_read / team_agency_team_append（file=decisions|discipline|tasks）/ team_agency_team_archive（file=decisions|tasks）。",
		"- 名册与形态：team_agency_roster（get / upsert-team / set-role / retire / set-mode / delete / alerting）。",
		"- 换届与恢复：team_agency_rotate（prepare / claim / prepare-batch）；team_agency_recover（revive / reappoint）。",
		"- 看门狗与屏蔽：team_agency_watch（register / update / mute / unmute / list / clear / arm-team / disarm-team）；team_agency_block（list / unblock / clear-legacy）。",
		"- 默认：receiveMode=ask；sections.role=true、sections.resources=false；autoWatchdog=false；antiDrift.ledgerTransitionGate=false。",
	].join("\n");
}
