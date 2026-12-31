// F5: compact team status (pure read, bounded page) and action=help text.

import { open } from "node:fs/promises";
import { readDisarmStateSync } from "./watchdog-disarm.js";
import { TASKS_PROJECTION_SCAN, blackboardLines, blackboardPaths, deriveTasksView } from "./ledger.js";
import { lifecycleFor } from "./lifecycle.js";
import { memberIsLive } from "./shared.js";

export const COMPACT_DEFAULT_LIMIT = 8;
export const COMPACT_MAX_LIMIT = 20;
/** Bounded tail read for the task summary: at most this many bytes of the active tasks.md. */
export const TASKS_TAIL_MAX_BYTES = 4 * 1024 * 1024;

/** Bounded tail read (R2 可留): never loads the whole active tasks.md; returns the last `maxLines` non-empty data rows. */
export async function readTasksTailRows(file, maxLines = TASKS_PROJECTION_SCAN, maxBytes = TASKS_TAIL_MAX_BYTES) {
	const handle = await open(file, "r");
	try {
		const info = await handle.stat();
		const size = info.size;
		if (size === 0) return [];
		const start = Math.max(0, size - maxBytes);
		const buffer = Buffer.alloc(size - start);
		let read = 0;
		while (read < buffer.length) {
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
			if (bytesRead <= 0) break;
			read += bytesRead;
		}
		let text = buffer.subarray(0, read).toString("utf8");
		if (start > 0) {
			// The byte window may start mid-line (and mid-codepoint): drop the leading partial line.
			const firstNewline = text.indexOf("\n");
			text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
		}
		const rows = blackboardLines(text).filter((line) => !line.startsWith("> 归档指针："));
		return rows.slice(-maxLines);
	} finally {
		await handle.close();
	}
}

/** Members that are enabled for auto-recovery (desired=active) but not currently live (R2-3: live-external is live). */
export function pendingRecoveryMembers(records, teamName) {
	if (!Array.isArray(records)) return [];
	return records.filter((record) => record !== null && typeof record === "object"
		&& record.team === teamName && record.desired === "active" && !memberIsLive(record));
}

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
	let snapshot = null;
	try { snapshot = typeof policy.snapshot === "function" ? policy.snapshot() : null; } catch { snapshot = null; }
	const backendNote = snapshot !== null && typeof snapshot === "object" && (snapshot.backend || snapshot.health)
		? `（后端 ${snapshot.backend ?? "?"} · health ${snapshot.health ?? "?"}）`
		: "";
	const placement = (typeof policy.placementLine === "function" ? policy.placementLine() : "存储：未知") + backendNote;
	const teams = teamName === null ? view.teams : view.teams.filter((team) => team.name === teamName);
	if (limit < 3 || limit > COMPACT_MAX_LIMIT || !Number.isInteger(limit) || !Number.isInteger(cursor) || cursor < 0) return ["参数错误：compact 分页参数非法。"];
	const disarmState = readDisarmStateSync();
	const disarmed = disarmState.teams;
	const entries = [];
	if (disarmState.error !== null) entries.push(`⚠ watchdog-disarm 状态不可读（${disarmState.error}）：关闭状态未知，自动看门狗按 fail-closed 不挂`);
	if (teams.length === 0) entries.push("（无团队）");
	let lifecycleMembers = null;
	try {
		const lifecycle = lifecycleFor(ctx);
		if (lifecycle !== undefined && typeof lifecycle.listMembers === "function") lifecycleMembers = lifecycle.listMembers();
	} catch { lifecycleMembers = null; }
	const taskSummary = async (team) => {
		if (typeof team.workspace !== "string" || team.workspace === "") return { indexed: false, text: "未索引（无 workspace 记录）" };
		try {
			const rows = await readTasksTailRows(blackboardPaths(team).tasks);
			const derived = deriveTasksView(rows);
			const open = derived.views.filter((entry) => entry.claim === null || entry.claim.kind !== "done").length;
			const disputes = derived.views.filter((entry) => entry.unresolved.length > 0).length;
			let latest = "无";
			for (const row of rows) {
				const matched = /^(\d+)\s*\|\s*([^|]+)/u.exec(row);
				if (matched !== null) latest = `tasks #${matched[1]}（${matched[2].trim()}）`;
			}
			return { indexed: true, text: `未结 ${open} · 争议 ${disputes} · 最近变更 ${latest}（最近 ${TASKS_PROJECTION_SCAN} 行索引）` };
		} catch (error) {
			const code = error !== null && typeof error === "object" ? error.code : undefined;
			if (code === "ENOENT") return { indexed: true, text: "未结 0 · 争议 0 · 最近变更 无（空）" };
			return { indexed: false, text: "未索引（tasks.md 不可读）" };
		}
	};
	for (const team of teams) {
		const roles = Array.isArray(team.roles) ? team.roles : [];
		const autoRows = Array.isArray(view.watchdogs) ? view.watchdogs.filter((entry) => entry?.origin === "auto" && entry?.team === team.name) : [];
		const watchMode = disarmState.error !== null ? "未知(disarm 不可读)" : disarmed.has(team.name) ? "已关闭(disarm-team)" : autoRows.length > 0 ? `自动${autoRows.length}条` : "未开启";
		entries.push(`- 团队 ${team.name} · 形态 ${team.mode ?? "sessions"} · 看门狗 ${watchMode} · 未读 未知（无未读索引）`);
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
		let recoveryText = "待恢复：未索引（lifecycle 不可读或未启用）";
		if (lifecycleMembers !== null) {
			const mine = pendingRecoveryMembers(lifecycleMembers, team.name);
			if (mine.length === 0) recoveryText = "待恢复：无";
			else recoveryText = `待恢复：${mine.map((record) => `${record.role}=${record.id}（actual=${record.actual ?? "?"}${record.error ? ` · error=${record.error}` : ""}${record.nextAt ? ` · 下次 ${new Date(record.nextAt).toISOString()}` : ""}）`).join("；")}`;
		}
		entries.push(`  ${recoveryText}`);
		const summary = await taskSummary(team);
		entries.push(`  任务：${summary.text}`);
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

const HELP_TOPICS = {
	status: [
		"- team_agency_status：省略 view 看八段状态卡；view=compact 看纯读短卡（默认 ≤8 行，limit 3..20、cursor 分页；team 过滤）；action=forensics 读崩溃现场；action=help [topic] 看帮助。action 只有 forensics / help；gc-preview 未实现（t-81 遗留）。",
		"- compact 字段：存储落点/后端健康、团队/形态/看门狗/未读边界、成员状态、待恢复原因、任务未结/争议/最近变更（tasks.md 活跃档最近 500 行索引，失败标未索引）。",
	],
	send: [
		"- team_agency_send：targetSessionId 或 targets（≤8，互斥）；地址支持裸 id、id:<id>、team:<队>/<角色>、team:<队>/*（仅现任协调者）、resident:<name>。",
		"- meta：type=ruling|receipt|report|ask，pri=P0|P1|P2，ref≤16；task 显式台账（仅单目标）：assign / claim / done / block / finish / notify；普通 send 不传 task 零台账副作用。",
	],
	tasks: [
		"- 黑板：team_agency_team_read 读；team_agency_team_append file=decisions|discipline|tasks 写（每行 2000 码点）；team_agency_team_archive file=decisions|tasks 显式归档（只搬不删、号不回卷）。",
		"- tasks kind=plan|claim|done|block|dispute|retract；plan 自动分配 t-<最大+1>，其余必须带已登记 task；受管任务 claim/done/block 仅被指派者且遵守 claim→block→resume claim→done。",
	],
	roster: ["- team_agency_roster：get / upsert-team / set-role / retire / set-mode / delete / alerting；创建即把调用会话播种为 coordinator 现任；set-mode/delete 需人类确认。"],
	rotate: ["- team_agency_rotate：prepare（现任或 successor=auto）→ claim（继任者凭令牌）；prepare-batch（现任协调者整队）；发起前先问用户，成员自述上下文耗尽不是理由。"],
	recover: [
		"- team_agency_recover：revive / reappoint（窄恢复，发起域=现任成员或最近一任前任）；revive-batch（批量 dead 现任，mode=resume|auto；live-external 视为活、deleted 不入选）；auto（mode=query|enable|disable，精确 role+sessionId）；gc 未实现（GC 后端尚未接线，仅返回 unsupported，列为 t-81 遗留项）。",
	],
	watch: ["- team_agency_watch：register/update/mute/unmute/list/clear（手工注册，上限 3 条/会话）；arm-team 现任协调者幂等补挂；disarm-team 持久关闭且不能被 rearm 复挂；mute/unmute 只暂停投递。"],
	block: ["- team_agency_block：list / unblock（仅屏蔽发起方解除）/ clear-legacy（逐条清旧全局名单；本人不清自己的）。"],
	summon: ["- team_agency_summon：create（仅现有 workspaceId+name，可选 preset 或完整 provider+model，拒绝 cwd/path/sessionId/team）；workspaces/list/get/retire/resume/remove；默认当前工作区，跨区需 scope=profile 并确认；create 成功后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。"],
	defaults: ["- 默认：receiveMode=ask；sections.role=true、sections.resources=false；autoWatchdog=false；antiDrift.ledgerTransitionGate=false；资源段状态卡始终按需可读。"],
};

/** Help text for `team_agency_status action=help [topic=...]`; topics return their own subset. */
export function helpText(topic = "") {
	const wanted = typeof topic === "string" ? topic.trim().toLowerCase() : "";
	if (wanted !== "" && Object.prototype.hasOwnProperty.call(HELP_TOPICS, wanted)) {
		return [`团队协作工具速查（topic=${wanted}）：`, ...HELP_TOPICS[wanted]].join("\n");
	}
	const header = wanted === "" ? "团队协作工具速查：" : `团队协作工具速查（未知 topic=${wanted}；可用 topic：${Object.keys(HELP_TOPICS).join(" / ")}）：`;
	const lines = [header];
	lines.push("- team_agency_list_sessions / export：会话列表（readIds 或 offset）与全量导出。");
	for (const key of Object.keys(HELP_TOPICS)) lines.push(...HELP_TOPICS[key]);
	return lines.join("\n");
}
