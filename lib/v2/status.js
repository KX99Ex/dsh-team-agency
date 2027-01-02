// 0.10.2 v2 team_agency_status (read-only minimal status card).
//
// Teams: the caller's teams, or an explicitly named team. Shows each role's
// current session, vacant seats, and live/cold (via agents.get). Task watchdog
// and context watermark are explicit placeholders for step 3. Keeps view=compact
// (cursor pagination) and action=help (v2 help). No old pending/forensics/
// morphology/alerting rows.

export function v2HelpText() {
	return [
		"【team_agency v2 帮助 · 0.10.2（v2 默认启用；旧 0.10.1 工具/面板/路由已移除）】",
		"数据文件：$DSH_HOME/team-agency/teams-v2.json（团队，含 role duty 与 contextWatch，旧档读取时 handoff-alert 缺 contextWatch 归一为 {thresholdPercent:70, roles:\"all\"}）、auth-v2.json（队外授权）、duty-snapshots-v2.json（role duty 绑定快照）；团队 teamRoot 内 tasks-v2.jsonl / handoff-v2.jsonl / blocks-v2.json / handoff/；旧 0.10.1 的 tasks.md / decisions.md / roster.md / handoff-*.md 不读不写不删；旧 policy.json 仅首次启动（teams-v2.json 不存在时）只读迁移一次（只取现役 team/roles，teamRoot=<旧 workspace>/team/<name>，compact、topology all、duty 空；pending/provisional/旧授权/旧看门狗丢弃；旧文件字节不变），已有 teams-v2.json 不覆盖不重复迁移，损坏 teams-v2 fail-closed。",
		"",
		"- team_agency_send：队内按角色发送。team 必填 + role（角色名；\"*\" 为广播，仅该队现任 coordinator）或 roles[]（多选角色名，互斥）+ message。发送者身份=宿主 caller session 在该队的现任角色；不能发给自己。拓扑 all 全通 / custom 有向边；多选时不在范围/vacant/self/rate-limited/blocked 的目标逐个 refused(reason)，其余合法目标继续。**发送限速（仅 send）**：按发送方 session 滑动窗口，默认 10 点/60s（运行时可配 sendRateLimit {limit, windowMs}）；单目标 send 扣 1 点、roles[] 逐目标各扣 1 点，超限目标 refused(reason=rate-limited) 且不投递不唤醒，路由层判定早于 ensureLive/resume；**广播 role:\"*\" 一次调用固定扣 3 点（不再逐目标扣）**：发送前配额 <3 点 → 整次广播拒绝（顶层 error.code=rate-limited、results 空、零投递零唤醒、不扣点、不部分发），≥3 点 → 一次性扣 3 后照常按拓扑/现任投递；phone/task/handoff 不受限。**临时禁言**：被 coordinator block-member 的角色现任发送（含广播）被拒 error.code=member-blocked、不投递不唤醒；仅禁 send，task.done/handoff.submit/名册变更不受影响。**活跃信号**：assignee 自己发出的有效 send（发给谁都算）会刷新其 open 任务 lastActiveAt（append-only activity 事件），coordinator probe/别人消息不刷新。无 pairs/确认/授权；不接受 session id / resident:<name> / task / meta。冷目标自动唤醒（single-flight），恢复后重验仍在任/拓扑；失败只报错不换人。",
		"- team_agency_phone：队外按单个 sessionId 发送（+message）。授权只在新 auth-v2.json：默认拒绝；确认框四选项：允许（本次）/始终允许（记住发送方）/配对（双向免确认）/拒绝（不授予，不提供屏蔽）；确认框在发送方/调用方会话弹出（绑定 caller live root agent，是 agent-scoped 对话框；不是目标/接收方弹框），提问/选项指代发送方与目标会话；冷目标在授权通过后才 ensureLive/resume 并投递；无确认服务/超时/迟到/abort/拒绝/未识别答案都拒发且不唤醒不投递；旧 pairs/trustedSenders/rememberTargets/blocks 不参与。",
		"- team_agency_roster：只读。action=get（team?；成员可见自己现任的团队；列出角色、职责（duty）、现任、vacant、任期史）；action=sessions（仅现任 coordinator；query 按标题/ID 包含匹配、limit 默认 20、cursor；列根会话：排除 subagent（origin!==\"subagent\" 且 delegationDepth===0），带标题、活/冷、最近活动）。",
		"- team_agency_team：coordinator-only 写。action=create（默认 v2；经 userQuestions 建队表单三问：团队名、teamRoot、上下文模式 compact|handoff-alert；args 的 team/name/teamRoot/contextMode 作为建议值，表单留空/跳过则采用该题建议值，跳过且无建议→invalid-args 零创建；teamRoot 恒有推荐值：args 建议优先，否则由 caller live root agent 的 session.header.cwd 推导 <cwd>/team/<团队名>，无 cwd 且无建议→弹表单前 invalid-args；contextMode 不默认 compact；表单题目留空/跳过采用建议，取消/超时/答非所问/非法值拒绝零创建；成功后创建者自动为 coordinator；不接受 instructions；contextWatch?、topology? 可选由 args 传入）/ set-context-watch（team, thresholdPercent?, roles?；仅 coordinator，仅 handoff-alert；thresholdPercent 整数 1–99 默认 70；roles=\"all\" 或已存在非 coordinator 角色名数组；对当前活动可见窗口校验 5 个百分点余量，违反→invalid-threshold 零写入）/ delete（需 userQuestions 人工确认；确认期变更拒绝）/ add-role（team, role, duty?；建角色时可定义职责文本）/ remove-role / set-role（team, role, sessionId；绑定那一刻把该角色当前 duty 快照注入该会话 system prompt；之后改 duty/清岗/删角色不回头改已绑会话，下一次 set-role 才重新快照；注入失败返回 duty-inject-failed 且零变更）/ clear-role / set-role-duty（team, role, duty；仅 coordinator；改职责文本，不影响已绑会话 prompt，下一次 set-role 生效）/ **block-member（team, role, durationMinutes? 默认 30，上限 1440，reason?）** 仅该队现任 coordinator，角色须存在且非 coordinator；写入 `<teamRoot>/blocks-v2.json`，按到期时间自动失效、重启仍生效，重复 block 更新 until；结果明确写清角色禁言至何时；仅拒该角色现任的队内 send（reason member-blocked；不投递不唤醒，广播也拒），不拦 task.done/handoff.submit/名册变更；需 coordinator 自行向用户报告。**unblock-member（team, role）** 仅 coordinator，提前解除（幂等；无条目不报错）。duty 纯指导，不参与权限/拓扑判定；coordinator 角色受保护。",
		"- team_agency_summon：action=create 新建普通宿主会话（name、workspaceId、preset? 或 provider+model?；可选 team?+role? 直接绑定——仅该队 coordinator、role 必须存在且 vacant）。只建宿主 session（标题=name、cwd 由 workspaceId 解析），不写 lifecycle/resident/grant；绑定失败保留已建会话并报告 created-unbound。",
		"- team_agency_task：v2 任务台账（teamRoot/tasks-v2.jsonl 新文件；旧 tasks.md 不读不写不删；新编号 t-1 起；事件 start/delivery/done/abandon/**activity**，parser 严格校验）。action=start（coordinator：team, role, brief；assigneeRole 不得为 coordinator；同角色最多 1 open；落账后经 v2 delivery 投递任务书给该角色现任会话（冷则 resume，含目标/输入/产出验收/请回执“收到 t-N”）；投递失败记录 delivery refused 并系统 abandoned 回滚释放角色锁，返回 delivery-failed，不换人）/ done（仅任务绑定的 assigneeSessionId；team, taskId, result；重复相同 done 幂等，不同结果/已 abandoned 拒绝；done 后经 delivery 通知 coordinator，通知失败不重开）/ abandon（coordinator；仅当宿主核实绑定 session 不存在/不可恢复或 workspace 不可用等；无成功 delivery 记录的残留可直 abandon；记录证据不计 done）/ get（coordinator 或绑定 assignee；task/brief/result/事件时间线/投递记录，含 lastActiveAt）。**任务看门狗**：open 任务从 start 起计时，lastActiveAt 初始=startedAt，仅 assignee 自己发出的有效 send（发给谁都算）追加 activity 刷新并持久化；coordinator probe、别人消息、session 活跃/step/工具活动不算。默认每 10 分钟周期（插件 watchdogMinutes 可配）无活跃且未 done/abandoned → 经 delivery 提醒该队 coordinator（taskId/角色/绑定 session/已持续/距上次活跃/提醒次数/session 读数：存活/运行态/最近活动/上下文水位若可得）；每 N 周期只提醒一次，失败下次轮询重试不崩溃；不自动戳 assignee、不自动 done/abandon；重启后从 open 任务+lastActiveAt 重排，已超时先等启动宽限（默认 5s）只补一次。open 任务阻止该角色换人/清岗/删角色与团队删除（inFlightTasks）。",
		"- team_agency_handoff：v2 交接文档 AGC（agent-generated content；teamRoot/reference/handoff-template.md 六项证据向模板；teamRoot/handoff/ 新目录；旧 handoff-*.md 不读不动）。action=submit（该角色现任：team, role, content, notes?；content 必须含 AGC 六项硬节 Changed / Verified / Not verified / Open questions / Repository / Next action 且去除注释后非空；Notes 可选；插件自动生成文档头部事实（team/role/前任现任/时间/version/open tasks，来自 roster 与 task store），作者不要手改；同一 team/role 复用 handoffId、version 递增；返回 handoffId+version+digest+facts；旧内置五节模板自动升级为 AGC，自定义模板不覆盖）/ deliver（coordinator：team, handoffId, targetSessionId 或 targetRole；目标须为团队现任成员/角色现任；绑定最新版本并记录，delivery 通知目标“请阅读 handoff <id>；对照 Repository 与任务记录核验，发现不一致先报告”）/ read（仅 deliver 绑定的目标新成员可读；coordinator/原作者/其他成员不可读除非自身被绑定；返回绑定版本完整文档（头部事实+正文）+元数据并校验 sha256，记录 ack（版本/时间）；read 重验现任；软门只证明读取版本，不硬门禁）。",
		"- team_agency_status：只读状态卡（我所在/指定 team 的角色、现任、vacant、会话活/冷、在飞 open 任务 taskId/assignee/绑定会话/开始时间/lastActiveAt/提醒次数/下次提醒/上次提醒失败、被禁言角色与到期、上下文水位读数）；任务看门狗读数已接入（3a），上下文水位读数已接入（3b：handoff-alert 团队显示 scope 内活动会话 tokens/W/percent/阈值 A/压缩点 T/是否越线/档位/提醒次数，配置不合法或失败 turn 无读数单独标注不误报；compact 团队标注模式不监控；冷会话不读历史快照）；view=compact 分页（limit/cursor，含任务行、禁言行、mode 行与水位行）；action=help。",
		"- 上下文换班预警（3b，仅 handoff-alert 模式）：`contextWatch={thresholdPercent: 70 默认（整数 1–99）, roles?: 角色名数组（省略 = 所有非 coordinator 现任角色；coordinator 永不入 scope）}`。校验：W=contextPressure.contextWindow，A=ceil(W×p/100)，T=floor(min(W×r, W−H))，默认 r=0.9、H=32768（compaction 配置/模型覆盖可读即用），要求 0<A 且 A < T−5%·W（留 5 个百分点余量）；设置/修改时对当前活动可见窗口校验，违反→invalid-threshold 零写入；无可校验窗口可先存，运行时该窗口配置不合法→不报警并在 status 标配置不合法。读数仅取活动会话（agents.get 存在；优先 sessionProjections.getProjections(agent.session,[\"contextPressure\",\"modelSelection\"])，否则 observeSession 的实时投影），冷会话跳过；只有 {surfaceTokens} 的失败 turn 视为无读数、不当 0% 压力。触发：pressureTokens≥A → 经公共投递层提醒该队 coordinator（角色/会话/tokens/W/百分比/阈值 A/T/档位/建议 handoff 换人；不自动换人，换人仍由 coordinator 走 set-role 并在对话里用户确认）。同一档位只提醒一次；压力回落再升（低于 A 重置、或降到较低档后再升）、上涨到更高档（每 +5%·W 一档）、角色换人或 contextWatch 配置变更后可再提醒；投递失败不崩、记录 lastError 下轮重试。定时器为 runtime 内部定时器（applyV2 在 ctx.effect 启动、dispose 清理、timer unref，间隔可配 contextWatchPollIntervalMs）。",
	].join("\n");
}

function fail(code, message) {
	return { ok: false, error: { code, message } };
}

function liveLabel(value) {
	return value === true ? "活" : value === false ? "冷" : "未知";
}

function fmtPercentOne(value) {
	return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "?";
}

export async function runStatus({ core, taskStore, args, caller, agents, watchdog, blockStore, contextWatcher } = {}) {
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
	const rows = await Promise.all(selected.map(async (team) => {
		let openTasks = [];
		let tasksError;
		if (typeof taskStore?.listOpen === "function") {
			try {
				const rawTasks = taskStore.listOpen(team);
				const readings = typeof watchdog?.describe === "function" ? watchdog.describe(team, rawTasks) : [];
				openTasks = rawTasks.map((task) => {
					const reading = readings.find((entry) => entry.taskId === task.taskId);
					return {
						taskId: task.taskId, assigneeRole: task.assigneeRole, assigneeSessionId: task.assigneeSessionId,
						startedAt: task.startedAt, brief: task.brief,
						lastActiveAt: reading?.lastActiveAt ?? task.lastActiveAt ?? task.startedAt,
						reminderCount: reading?.reminderCount ?? 0,
						lastReminderAt: reading?.lastReminderAt ?? null,
						nextRemindAt: reading?.nextRemindAt ?? null,
						lastWatchdogError: reading?.lastError ?? null,
					};
				});
			} catch (error) {
				tasksError = `${error?.code ?? "error"}: ${error?.message ?? error}`;
			}
		}
		let blocks = [];
		let blocksError;
		if (blockStore !== undefined && blockStore !== null && typeof blockStore.listActive === "function") {
			try {
				blocks = blockStore.listActive(team.teamRoot, team.id).map((entry) => ({
					role: entry.role, blockedAt: entry.blockedAt, blockedUntil: entry.blockedUntil, by: entry.by, reason: entry.reason,
				}));
			} catch (error) {
				blocksError = `${error?.code ?? "blocks-v2-corrupt"}: ${error?.message ?? error}`;
			}
		}
		let contextWatchConfig;
		let contextReadings = [];
		let contextColdRoles = [];
		let contextError;
		if (team.contextMode === "handoff-alert") {
			const watch = team.contextWatch ?? { thresholdPercent: 70, roles: "all" };
			contextWatchConfig = { thresholdPercent: watch.thresholdPercent, roles: watch.roles };
			if (contextWatcher !== undefined && contextWatcher !== null && typeof contextWatcher.describeTeam === "function") {
				try {
					const snapshot = await contextWatcher.describeTeam(team);
					contextReadings = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
					contextColdRoles = Array.isArray(snapshot?.coldRoles) ? snapshot.coldRoles : [];
				} catch (error) {
					contextError = `${error?.code ?? "error"}: ${error?.message ?? error}`;
				}
			}
		}
		return {
			id: team.id,
			name: team.name,
			teamRoot: team.teamRoot,
			contextMode: team.contextMode,
			...(contextWatchConfig === undefined ? {} : { contextWatch: contextWatchConfig }),
			topology: team.topology,
			roles: (team.roles ?? []).map((role) => {
				const current = typeof role.current === "string" && role.current !== "" ? role.current : null;
				let live = null;
				if (current !== null && typeof agents?.get === "function") {
					try { const found = agents.get(current); live = found !== undefined && found !== null; } catch { live = null; }
				}
				return { role: role.role, current, vacant: current === null, live };
			}),
			openTasks,
			blocks,
			contextReadings,
			contextColdRoles,
			...(tasksError === undefined ? {} : { tasksError }),
			...(blocksError === undefined ? {} : { blocksError }),
			...(contextError === undefined ? {} : { contextError }),
			...(watchdog?.lastTickError ? { watchdogError: watchdog.lastTickError } : {}),
		};
	}));
	const base = {
		ok: true,
		version: "0.10.2-v2",
		teams: rows,
		watchdog: { minutes: typeof watchdog?.minutes === "number" ? watchdog.minutes : 10, graceMs: typeof watchdog?.graceMs === "number" ? watchdog.graceMs : null },
		contextWatcher: { pollMs: typeof contextWatcher?.pollMs === "number" ? contextWatcher.pollMs : null, lastTickAt: contextWatcher?.lastTickAt ?? null, lastTickError: contextWatcher?.lastTickError ?? null },
		placeholders: {},
	};
	if (a.view === "compact") {
		const lines = [];
		for (const team of rows) {
			const watch = team.contextWatch;
			lines.push(`${team.name}/mode: ${team.contextMode}${team.contextMode === "handoff-alert" ? ` threshold=${watch?.thresholdPercent ?? 70}% roles=${Array.isArray(watch?.roles) ? watch.roles.join(",") : "all"}` : "（不监控上下文水位）"}`);
			for (const role of team.roles) {
				lines.push(`${team.name}/${role.role}: ${role.vacant ? "vacant" : `${role.current} [${liveLabel(role.live)}]`}`);
			}
			for (const task of team.openTasks) {
				lines.push(`${team.name}/task:${task.taskId} ${task.assigneeRole}（${task.assigneeSessionId}） since ${task.startedAt} lastActive=${task.lastActiveAt} reminders=${task.reminderCount} next=${task.nextRemindAt ?? "?"}${task.lastWatchdogError ? ` watchdogError=${task.lastWatchdogError}` : ""}`);
			}
			for (const block of team.blocks ?? []) {
				lines.push(`${team.name}/block:${block.role} until=${block.blockedUntil}${block.reason ? ` reason=${block.reason}` : ""}`);
			}
			for (const row of team.contextReadings ?? []) {
				const state = row.available !== true ? "no-reading" : row.valid !== true ? "invalid-threshold" : row.above ? "above" : "below";
				lines.push(`${team.name}/water:${row.role} ${row.sessionId} tokens=${row.pressureTokens ?? "?"}/${row.contextWindow ?? "?"} percent=${fmtPercentOne(row.percent)}% threshold=${row.thresholdPercent}% A=${row.A ?? "?"} T=${row.T ?? "?"} state=${state} tier=${row.tier ?? 0} reminders=${row.alertCount ?? 0}${row.lastError ? ` lastError=${row.lastError}` : ""}`);
			}
			if ((team.contextColdRoles ?? []).length > 0) lines.push(`${team.name}/water-cold: ${team.contextColdRoles.join(",")}（冷会话跳过，不读历史快照）`);
			if (team.contextError !== undefined) lines.push(`${team.name}/water-error: ${team.contextError}`);
			if (team.tasksError !== undefined) lines.push(`${team.name}/tasks-error: ${team.tasksError}`);
			if (team.blocksError !== undefined) lines.push(`${team.name}/blocks-error: ${team.blocksError}`);
			if (team.watchdogError !== undefined) lines.push(`${team.name}/watchdog-error: ${team.watchdogError}`);
		}
		if (base.contextWatcher.lastTickError) lines.push(`context-watch-error: ${base.contextWatcher.lastTickError}`);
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
		out.push(`  在飞任务（open）：${team.openTasks.length === 0 ? "（无）" : ""}`);
		for (const task of team.openTasks) {
			out.push(`  - ${task.taskId}：角色 ${task.assigneeRole}（会话 ${task.assigneeSessionId}），开始 ${task.startedAt}；lastActive ${task.lastActiveAt}；提醒 ${task.reminderCount} 次；下次提醒 ${task.nextRemindAt ?? "未知"}${task.lastReminderAt ? `；上次提醒 ${task.lastReminderAt}` : ""}${task.lastWatchdogError ? `；上次提醒失败：${task.lastWatchdogError}` : ""}`);
		}
		if (team.tasksError !== undefined) out.push(`  - 任务读取失败：${team.tasksError}`);
		out.push(`  任务看门狗：已接入（周期 ${result.watchdog?.minutes ?? 10} 分钟；仅 assignee 自己发出的 send 刷新活跃；每周期提醒一次；启动宽限 ${result.watchdog?.graceMs ?? "?"}ms）`);
		if (team.watchdogError !== undefined) out.push(`  - 看门狗巡检错误：${team.watchdogError}`);
		out.push(`  禁言中的角色：${(team.blocks ?? []).length === 0 ? "（无）" : ""}`);
		for (const block of team.blocks ?? []) {
			out.push(`  - ${block.role}：禁言至 ${block.blockedUntil}（自 ${block.blockedAt}；by ${block.by}${block.reason ? `；reason: ${block.reason}` : ""}）`);
		}
		if (team.blocksError !== undefined) out.push(`  - 禁言读取失败：${team.blocksError}`);
		if (team.contextMode === "handoff-alert") {
			const watch = team.contextWatch ?? { thresholdPercent: 70, roles: "all" };
			const rolesText = Array.isArray(watch.roles) ? watch.roles.join("、") : "全部非 coordinator 现任角色";
			out.push(`  上下文水位（handoff-alert 预警）：阈值 ${watch.thresholdPercent}%；范围 ${rolesText}；自动换人关闭（仅提醒 coordinator；换人仍由 coordinator 走 set-role + 用户确认）`);
			if ((team.contextReadings ?? []).length === 0) out.push("    （无活动在 scope 会话的实时读数）");
			for (const row of team.contextReadings ?? []) {
				if (row.available !== true) {
					out.push(`  - ${row.role}（会话 ${row.sessionId}）：无有效水位读数（${row.readReason ?? "失败 turn/未采样"}）；不视为 0%，不报警`);
				} else if (row.valid !== true) {
					out.push(`  - ${row.role}（会话 ${row.sessionId}）：配置不合法（${row.invalidReason ?? "invalid-threshold"}）——W=${row.contextWindow} tokens，阈值 ${row.thresholdPercent}% 不满足 5 个百分点余量（A=${row.A ?? "?"}，T=${row.T ?? "?"}）；不报警，请降低 thresholdPercent`);
				} else {
					out.push(`  - ${row.role}（会话 ${row.sessionId}）：${row.pressureTokens}/${row.contextWindow} tokens（${fmtPercentOne(row.percent)}%）；阈值 ${row.thresholdPercent}%（A=${row.A}）；压缩点 T=${row.T}（r=${row.thresholdRatio}，H=${row.headroomTokens}）；${row.above ? `越线（档位 ${row.tier}）` : "未越线"}；已提醒 ${row.alertCount ?? 0} 次${row.lastAlertAt ? `（最近 ${row.lastAlertAt}）` : ""}${row.lastError ? `；上次提醒失败：${row.lastError}` : ""}`);
				}
			}
			if ((team.contextColdRoles ?? []).length > 0) out.push(`  - 冷会话跳过（不读历史快照、不视为实时）：${team.contextColdRoles.join("、")}`);
			if (team.contextError !== undefined) out.push(`  - 水位读取错误：${team.contextError}`);
		} else {
			out.push("  上下文水位：compact 模式（不监控水位；仅 handoff-alert 模式预警）");
		}
	}
	if (result.contextWatcher?.lastTickError) out.push(`  上下文水位巡检错误：${result.contextWatcher.lastTickError}`);
	return out.join("\n");
}
