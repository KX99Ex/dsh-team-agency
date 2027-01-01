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
		"- team_agency_send：寻址串放 targetSessionId（单目标）或 targets 数组（≤8，互斥）；没有 target 参数。地址支持裸 session id、id:<id>、team:<队>/<角色>、team:<队>/*（仅现任协调者）、resident:<name>；传 target 会报错并提示改用 targetSessionId。",
		"- meta：type=ruling|receipt|report|ask，pri=P0|P1|P2，ref≤16；task 显式台账（仅单目标）：assign / claim / done / block / finish / notify；普通 send 不传 task 零台账副作用。",
	],
	tasks: [
		"- 黑板：team_agency_team_read 读；team_agency_team_append file=decisions|discipline|tasks 写（每行 2000 码点）；team_agency_team_archive file=decisions|tasks 显式归档（只搬不删、号不回卷）。",
		"- tasks kind=plan|claim|done|block|dispute|retract；plan 自动分配 t-<最大+1>，其余必须带已登记 task；受管任务 claim/done/block 仅被指派者且遵守 claim→block→resume claim→done。",
	],
	roster: ["- team_agency_roster（名册/编制查询 + resident 成员管理）：get（团队/角色/现任/各队参数，只读不弹窗）；upsert-team（创建/认领并播种 coordinator；可选 workspace）；set-role（只把已有普通会话登记为角色；普通会话必须真实存在，resident 不能手动 set-role，报 resident-independent）；retire/set-mode/delete/alerting；assign/unassign（已有 active resident 或普通会话入队/解绑；强制仅该队现任 coordinator，policy.writer=any 也不绕过；role 须空缺；普通会话必须真实存在；一个 resident 只能占一个团队角色；非 active resident 指路 resident-resume；按 name 解析含 retired/pending）；resident-list/resident-get/resident-retire/resident-resume/resident-remove（resident 生命周期管理；remove 只清登记不删 session）；workspaces/sessions（只读查询工作区/全部会话，可筛 workspaceId/team；sessions 输出 id/live|cwd/绑定，多队按查询团队标注；workspaceId 按 registry 归属过滤）。"],
	rotate: ["- team_agency_rotate：prepare（现任或 successor=auto）→ claim（继任者凭令牌）；prepare-batch（现任协调者整队）；发起前先问用户，成员自述上下文耗尽不是理由。"],
	recover: [
		"- team_agency_recover：revive 只用于现任无活动代理（dead/unloaded）时复活当前现任；现任有活动代理时拒绝，换人走 team_agency_rotate action=prepare（或 reappoint）。reappoint 窄恢复（发起域=现任成员或最近一任前任）；revive-batch（批量恢复 dead 现任：roster 当前角色现任 ∩ 全量 lifecycle 记录（listResidents resident 池 + listMembers 成员行，均不按 team 过滤）按 session id 匹配，role 用 roster 角色；候选前判型——无/空 team 的 resident 可恢复，非空 team 的 resident 与所有 member 行须存储 team/role 匹配当前有效 roster seat（slot.current===id、mode=sessions、无 provisional/pending、incarnation 一致），否则 stale 不计入候选并单列 staleSeatCurrent；普通会话现任如 coordinator 不算候选；调用方须为该队正式现任成员（非 provisional；仅 provisional 现任按只读候选处理/0 确认 0 恢复，同一 session 另有正式现任角色仍有效；auto enable/disable 同限正式成员）；resident 经 resumeResident、可恢复 member 行按 mode 以存储 team/role 走 resumeMember/setMemberAuto；live-external 视为活、deleted/retired 不入选；返回 0 项时返回 mode 并输出「没有可恢复候选」与分列计数：生命周期内现任 M 条（resident 池 X 条、成员行 Y 条；已活/dead/其它）、seat 已变不可恢复 D 条、非生命周期现任 E、roles 过滤、最终候选；结果带 recovered/succeeded/failed 与 unrecoverable 原因）；auto（mode=query|enable|disable，精确 role+sessionId）；gc 未实现。",
	],
	watch: ["- team_agency_watch：register/update/mute/unmute/list/clear（手工注册，上限 3 条/会话）；arm-team 现任协调者幂等补挂；disarm-team 持久关闭且不能被 rearm 复挂；mute/unmute 只暂停投递。"],
	block: ["- team_agency_block：list / unblock（仅屏蔽发起方解除）/ clear-legacy（逐条清旧全局名单；本人不清自己的）。"],
	summon: ["- team_agency_summon（只负责招人/新建 resident 会话，只有 create 一个动作，即 action=create）：现有 workspaceId+name（可先经 team_agency_roster action=workspaces 查询），可选 preset 或完整 provider+model，可选 team/role（直接入队；不指定 team=无队；指定 team 时调用者须该队现任 coordinator——强制仅现任 coordinator，policy.writer=any 也不绕过；role 须空缺、role 默认=name；确认期间/写前事务内复核 caller 仍为现任 coordinator，失败回滚）；create 需人类确认，成功后允许创建者发送一条首发消息（一次性）。本工具没有 list/get/retire/resume/remove/assign/unassign/workspaces；查团队成员用 team_agency_roster action=get；管理 resident 用 team_agency_roster action=resident-list|resident-get|resident-retire|resident-resume|resident-remove|assign|unassign。"],
	"create-team": [
		"- 建队三条路，先选对：① 批量建 worker 根会话（唯一自动建 worker 会话+登记 roster+建 pairs+挂看门狗）：由人/主会话执行 /team_session team=<name> roles=<...> task=<...>；② 只把已有普通会话登记为角色：team_agency_roster action=upsert-team team=<name>（播种调用会话为 coordinator 现任；可用 workspace=<已有绝对目录> 指定黑板工作区）→ action=set-role team=<name> role=<r> session=<普通会话 id>（普通会话必须真实存在）；③ resident 入队：新建用 team_agency_summon action=create name=<resident> workspaceId=<ws> team=<name> role=<r>（role 默认=name），已有 active resident 用 team_agency_roster action=assign name=<resident> team=<name> role=<r>。assign/unassign/summon 入队强制仅该队现任 coordinator（policy.writer=any 也不绕过）；普通会话必须真实存在；非 active resident 先 resident-resume。",
		"- team-agency-resident-* 是独立 resident，不能手动 set-role 入队（会报 resident-independent）；解绑用 team_agency_roster action=unassign；管理 resident 生命周期用 roster 的 resident-list/get/retire/resume/remove。",
		"- 查询：团队/角色/现任 session id/各队参数用 team_agency_roster action=get（只读不弹窗）；查 resident 用 team_agency_roster action=resident-list/resident-get（跨工作区 scope=profile 会弹确认框，或指定 workspaceId）；查工作区用 action=workspaces；查全部会话用 action=sessions。team_agency_summon 只招人，不是团队成员查询入口。",
		"- workspace：upsert-team 可选 workspace；黑板/任务文件按 team.workspace 落盘，协调者会话 cwd 应与目标工作区一致，否则显式传 workspace。",
	],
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
