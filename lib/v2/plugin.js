// 0.10.2 v2 host wiring: feature-flagged applyV2 + six tool definitions.
//
// TEAM_AGENCY_V2=1 selects this runtime from lib/index.js apply() BEFORE any
// legacy initialization (old import/policy/lifecycle/watchdogs/tools are skipped
// entirely, and nothing here reads or writes policy.json). Without the flag the
// old plugin path is unchanged. All persistent state lives in the new files:
//   $DSH_HOME/team-agency/teams-v2.json  (team-core)
//   $DSH_HOME/team-agency/auth-v2.json   (phone authorization)

import os from "node:os";
import path from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { wellFormed } from "../shared.js";
import { createTeamCore, teamsV2FilePath } from "./team-core.js";
import { createAuthV2Store, authV2FilePath } from "./auth-v2.js";
import { createDeliveryLayer } from "./delivery.js";
import { runSend, formatSendResult } from "./send.js";
import { runPhone, formatPhoneResult } from "./phone.js";
import { runRosterGet, runRosterSessions, formatRosterGet, formatRosterSessions } from "./roster.js";
import { runTeamAction, formatTeamResult, TEAM_V2_ACTIONS } from "./team-admin.js";
import { runSummonV2, formatSummonV2Result } from "./summon.js";
import { runStatus, formatStatusResult } from "./status.js";
import { createTaskStore } from "./task-store.js";
import { runTaskAction, formatTaskResult } from "./task-tools.js";
import { createHandoffStore } from "./handoff-store.js";
import { runHandoffAction, formatHandoffResult } from "./handoff-tools.js";
import {
	createDutySnapshotStore, createRoleDutyInjector, dutySnapshotsFilePath,
	formatRoleDutyPrompt, ROLE_DUTY_SECTION, ROLE_DUTY_SECTION_ORDER,
} from "./duty.js";

export const V2_ENV_FLAG = "TEAM_AGENCY_V2";

/** v2 tools are opt-in: only the exact value "1" enables them (default off). */
export function isV2Enabled(env = process.env) {
	return env !== undefined && env !== null && env[V2_ENV_FLAG] === "1";
}

/** Resolve the v2 data directory exactly like the legacy team-agency home (DSH_HOME, then homedir/.dsh). */
export function resolveV2Home({ env = process.env, homedir = () => os.homedir() } = {}) {
	const fromEnv = typeof env?.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
	if (fromEnv !== "") return path.join(fromEnv, "team-agency");
	let home = "";
	try { home = typeof homedir === "function" ? String(homedir() ?? "") : ""; } catch { home = ""; }
	if (home.trim() !== "") return path.join(home.trim(), ".dsh", "team-agency");
	throw Object.assign(new Error("无法解析 team-agency 数据目录（DSH_HOME 与 homedir 均不可用）"), { code: "path-unresolved" });
}

export function createV2Runtime(options = {}) {
	const ctx = options.ctx;
	const home = options.home ?? resolveV2Home({ env: options.env ?? process.env, homedir: options.homedir ?? (() => os.homedir()) });
	const dataFile = options.dataFile ?? teamsV2FilePath(home);
	const authFile = options.authFile ?? authV2FilePath(home);
	const get = (name) => (typeof ctx?.get === "function" ? ctx.get(name) : undefined);
	const agents = options.agents ?? ctx?.agents;
	const sessionQuery = options.sessionQuery ?? ctx?.sessionQuery;
	const systemPrompt = options.systemPrompt ?? (typeof ctx?.get === "function" ? ctx.get("systemPrompt") : undefined) ?? ctx?.systemPrompt;

	// Role duty snapshot store + core injector (Step 2c): every setRole /
	// claimVacantRole binding snapshots the role duty for that session. The
	// prompt section is registered whenever the host exposes the documented
	// `systemPrompt.section()` extension point (DSH 0.4.0-rc.1); if the service
	// resolves later, applyV2 defers registration through ctx.inject. If the host
	// never exposes it, the roster still records duty but no prompt injection can
	// occur (documented boundary).
	const dutyStore = options.dutyStore === null ? null : (options.dutyStore ?? createDutySnapshotStore({
		dataFile: options.dutyFile ?? dutySnapshotsFilePath(home),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	}));
	const injectRoleDuty = options.injectRoleDuty !== undefined
		? options.injectRoleDuty
		: (dutyStore === null ? null : createRoleDutyInjector({ store: dutyStore, ...(options.now === undefined ? {} : { now: options.now }) }));

	async function sessionExists(sessionId) {
		if (typeof agents?.get === "function") {
			const live = agents.get(sessionId);
			if (live !== undefined && live !== null) return true;
		}
		if (typeof sessionQuery?.listSessions !== "function") return false;
		const records = await sessionQuery.listSessions();
		return Array.isArray(records) && records.some((record) => record?.header?.id === sessionId);
	}

	const taskStore = options.taskStore ?? createTaskStore({
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
	const handoffStore = options.handoffStore ?? createHandoffStore({
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
	let coreRef = null;
	const inFlightTasks = options.inFlightTasks === undefined
		? (filter) => taskStore.hasInFlight(filter, coreRef)
		: options.inFlightTasks;
	const core = options.core ?? createTeamCore({
		dataFile,
		sessionExists,
		inFlightTasks,
		...(injectRoleDuty === null || injectRoleDuty === undefined ? {} : { injectRoleDuty }),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
	coreRef = core;
	const authStore = options.authStore ?? createAuthV2Store({
		dataFile: authFile,
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
	const delivery = options.delivery ?? createDeliveryLayer({
		agents,
		sessionQuery,
		get,
		...(options.now === undefined ? {} : { now: options.now }),
	});

	// Prompt section: one plugin-scoped registration; text is resolved per
	// assembly from the bound session's immutable snapshot (interpolate:false so
	// literal {{...}} in duty text is preserved verbatim).
	let dutySection = null;
	let disposeDutySection = null;
	function attachDutySection(systemPromptService) {
		if (dutyStore === null || dutySection !== null) return disposeDutySection;
		if (typeof systemPromptService?.section !== "function") return null;
		const baseOrder = typeof systemPromptService.getSectionOrder === "function"
			? systemPromptService.getSectionOrder("TEAM_POLICY")
			: ROLE_DUTY_SECTION_ORDER - 1;
		const spec = {
			name: ROLE_DUTY_SECTION,
			order: (Number.isFinite(baseOrder) ? baseOrder : ROLE_DUTY_SECTION_ORDER - 1) + 1,
			interpolate: false,
			replacement: "岗位职责快照已更新（角色重新绑定）。",
			retirement: "岗位职责快照不再适用。",
			text: (context) => {
				const sessionId = context?.agent?.id ?? context?.agent?.session?.id ?? context?.session?.id;
				if (typeof sessionId !== "string" || sessionId === "") return "";
				try {
					return formatRoleDutyPrompt(dutyStore.getSync(sessionId));
				} catch {
					// A damaged snapshot file must never break unrelated agents' assembly.
					return "";
				}
			},
		};
		try {
			disposeDutySection = systemPromptService.section(spec);
			dutySection = spec;
		} catch (error) {
			throw Object.assign(new Error(`无法注册 role duty 提示词段（duty-inject-unavailable）：${error?.message ?? error}`), { code: "duty-inject-unavailable" });
		}
		return disposeDutySection;
	}
	if (typeof systemPrompt?.section === "function") attachDutySection(systemPrompt);

	return {
		ctx, home, dataFile, authFile, core, authStore, taskStore, handoffStore, delivery, get, agents, sessionQuery,
		systemPrompt, dutyStore, injectRoleDuty: injectRoleDuty ?? null, attachDutySection,
		get dutySection() { return dutySection; },
		get disposeDutySection() { return disposeDutySection; },
		confirmTimeoutMs: options.confirmTimeoutMs ?? 180000,
	};
}

function textOutput() {
	return {
		schema: { type: "string" },
		render: (_args, value) => [{ type: "text", text: wellFormed(String(value)) }],
	};
}

/** Build the eight v2 tool definitions bound to one runtime. */
export function buildV2ToolDefinitions(runtime) {
	const callerOf = (exec) => exec?.agent?.id;
	const userQuestions = () => runtime.get("userQuestions");
	const agentPresets = () => runtime.get("agentPresets");
	const defaultModel = () => runtime.get("agentDefaultModel");
	const workspaceRegistry = () => runtime.get("workspaceRegistry");
	const sessionTitle = () => runtime.get("sessionTitle");

	const definitions = [];

	definitions.push({
		name: "team_agency_send",
		label: "v2 send",
		definition: defineTool({
			name: "team_agency_send",
			description: "v2 队内按角色发送消息。team 必填 + role（单个角色名；\"*\" 表示广播，仅该队现任 coordinator）或 roles[]（多选角色名）二选一 + message。发送者=宿主 caller session 在该队的现任角色；不能发给自己；拓扑 all 全通 / custom 有向边；多选时角色不存在/vacant/自投/越界的目标逐个返回 refused(reason) 并过滤，其余合法目标继续发送（不唤醒被拒目标）；无确认/无 pairs/无授权门；不接受 session id / resident:<name> / task / meta。冷目标自动 resume（按 sessionId single-flight），恢复后重验现任/拓扑再入队；resume 失败只报错不换人。",
			parameters: {
				team: { type: "string", required: true, description: "团队名（已存在）。" },
				role: { type: "string", description: "单个目标角色名；\"*\" 为广播（仅该队现任 coordinator）。与 roles 互斥。" },
				roles: { type: "array", items: { type: "string" }, description: "多选目标角色名（非空数组）；与 role 互斥；越界/vacant/self/未知角色逐个 refused 并过滤，其余继续。" },
				message: { type: "string", required: true, description: "要投递的消息正文。" },
			},
			output: textOutput(),
			timeoutMs: 60000,
			async execute(args, exec) {
				const result = await runSend({ core: runtime.core, delivery: runtime.delivery, args, sender: callerOf(exec), signal: exec?.signal });
				return formatSendResult(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_phone",
		label: "v2 phone",
		definition: defineTool({
			name: "team_agency_phone",
			description: "v2 队外直发：sessionId（单个）+ message。授权只存在新 auth-v2.json（旧 policy 的 pairs/trustedSenders/rememberTargets/blocks 不读）：已有配对或「始终允许」grant 直接发；否则经 userQuestions 向接收方弹四选项「允许（本次）/ 始终允许（记住发送方）/ 配对（双向免确认）/ 拒绝（不授予）」。默认拒绝：无确认服务/超时/拒绝/未识别答案都拒发；不提供屏蔽选项；不支持广播/数组/任务。冷目标先 resume 再由接收方 live agent 弹框；无确认服务或已有 grant 时不空唤醒。",
			parameters: {
				sessionId: { type: "string", required: true, description: "单个目标会话 id（不能是数组/广播）。" },
				message: { type: "string", required: true, description: "要投递的消息正文。" },
			},
			output: textOutput(),
			timeoutMs: 240000,
			async execute(args, exec) {
				const result = await runPhone({
					authStore: runtime.authStore, delivery: runtime.delivery, args, sender: callerOf(exec),
					userQuestions: userQuestions(), signal: exec?.signal, timeoutMs: runtime.confirmTimeoutMs,
				});
				return formatPhoneResult(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_roster",
		label: "v2 roster",
		definition: defineTool({
			name: "team_agency_roster",
			description: "v2 名册只读。action=get（team?：省略列出我现任的团队；指定需我是该队现任成员；给团队/角色/现任/vacant/任期史）或 action=sessions（仅现任 coordinator；query 按标题/ID 包含匹配大小写不敏感、limit 默认 20 最大 100、cursor 偏移；列根会话 origin!==\"subagent\" 且 delegationDepth===0，带标题 snapshot、活/冷、最近活动、下一页 cursor）。",
			parameters: {
				action: { type: "string", required: true, enum: ["get", "sessions"], description: "get 或 sessions。" },
				team: { type: "string", description: "get 可选：团队名（须为我现任的团队）。" },
				query: { type: "string", description: "sessions 可选：标题/ID 关键字包含匹配。" },
				limit: { type: "integer", description: "sessions 可选：每页条数（1–100，默认 20）。" },
				cursor: { type: "integer", description: "sessions 可选：偏移游标（非负整数，默认 0）。" },
			},
			output: textOutput(),
			timeoutMs: 60000,
			async execute(args, exec) {
				const caller = callerOf(exec);
				if (args?.action === "get") return formatRosterGet(await runRosterGet({ core: runtime.core, args, caller }));
				if (args?.action === "sessions") return formatRosterSessions(await runRosterSessions({ core: runtime.core, sessionQuery: runtime.sessionQuery, args, caller }));
				return "roster 失败 [invalid-action]：action 必须是 get 或 sessions 之一。";
			},
		}),
	});

	definitions.push({
		name: "team_agency_team",
		label: "v2 team",
		definition: defineTool({
			name: "team_agency_team",
			description: "v2 团队管理（coordinator-only 写）。action=create（team 团队名或 name、teamRoot、contextMode?、topology?；创建者自动成为该队 coordinator；不接受 instructions）/ delete（team；经 userQuestions 人工确认「确认删除」，取消/超时/无确认服务均不删；确认期任何变更 core 拒绝并报告原因）/ add-role（team, role, duty? 角色职责文本）/ remove-role（team, role）/ set-role（team, role, sessionId；sessionId 必须真实存在；禁 coordinator；绑定那一刻把该 role 的 duty 快照注入该 session 的 system prompt；改 duty/清岗/删角色不回头改已绑定会话，下一次 set-role 才重新快照；注入失败返回 duty-inject-failed 且零变更）/ clear-role（team, role；禁 coordinator）/ set-role-duty（team, role, duty；仅改角色职责文本，不影响已绑定会话 prompt，下一次 set-role 生效；duty 空字符串可清空）。duty 纯指导，不参与任何权限/拓扑判定。跨队非该队 coordinator 一律拒绝。block-member/unblock-member 留到第三步。",
			parameters: {
				action: { type: "string", required: true, enum: [...TEAM_V2_ACTIONS], description: "create / delete / add-role / remove-role / set-role / clear-role / set-role-duty。" },
				team: { type: "string", description: "团队名（create 时为团队名，也可用 name；其余动作必填）。" },
				name: { type: "string", description: "create 可选：团队名（与 team 同义；不能同时给不同的值）。" },
				teamRoot: { type: "string", description: "create 必填：teamRoot 绝对路径。" },
				contextMode: { type: "string", enum: ["compact", "handoff-alert"], description: "create 可选：上下文模式（默认 compact）。" },
				topology: { type: "json", description: "create 可选：{mode:\"all\"} 或 {mode:\"custom\",edges:[{from,to}]}。" },
				role: { type: "string", description: "add-role / remove-role / set-role / clear-role 必填：角色名。" },
				sessionId: { type: "string", description: "set-role 必填：目标会话 id（必须真实存在；不能设为 coordinator）。" },
				duty: { type: "string", description: "add-role 可选 / set-role-duty 必填：角色职责文本（指导性，支持多行；set-role-duty 传空字符串可清空）。" },
			},
			output: textOutput(),
			timeoutMs: 240000,
			async execute(args, exec) {
				const result = await runTeamAction({ core: runtime.core, args, caller: callerOf(exec), userQuestions: userQuestions(), agent: exec?.agent, signal: exec?.signal, timeoutMs: runtime.confirmTimeoutMs });
				return formatTeamResult(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_summon",
		label: "v2 summon",
		definition: defineTool({
			name: "team_agency_summon",
			description: "v2 招人（只有 action=create）：新建普通宿主根会话。name（标题）、workspaceId（宿主 workspaceRegistry 解析主目录，不接受 cwd/path）、preset? 或 provider+model?（缺省用宿主默认选择）；可选 team?+role? 直接绑定（仅该队现任 coordinator；role 必须存在且 vacant；role 默认=name）。只调宿主 agents.create 并设标题（sessionTitle.rename）；不写 lifecycle/resident/intent/grant，不碰 policy.json。若会话已创建但绑定失败：不删除会话，返回 created-unbound 并报告 sessionId。",
			parameters: {
				action: { type: "string", required: true, enum: ["create"], description: "create（唯一动作）。" },
				name: { type: "string", required: true, description: "会话标题（非空，≤200 字符）；team 给出未给 role 时同时作为默认 role 名。" },
				workspaceId: { type: "string", required: true, description: "现有宿主工作区 id（由 workspaceRegistry 解析 cwd）。" },
				preset: { type: "string", description: "可选：preset id（缺省由 agentPresets.resolve 默认解析）。" },
				provider: { type: "string", description: "可选：模型 provider；与 model 同时给。" },
				model: { type: "string", description: "可选：模型 id；与 provider 同时给。" },
				team: { type: "string", description: "可选：已存在团队名（与 role 成对；仅该队现任 coordinator）。" },
				role: { type: "string", description: "可选：团队已存在且 vacant 的角色名；给 team 未给 role 时默认为 name。" },
			},
			output: textOutput(),
			timeoutMs: 120000,
			async execute(args, exec) {
				const result = await runSummonV2({
					core: runtime.core, args, caller: callerOf(exec), agents: runtime.agents,
					agentPresets: agentPresets(), defaultModel: defaultModel(), workspaceRegistry: workspaceRegistry(),
					sessionTitle: sessionTitle(), signal: exec?.signal,
				});
				return formatSummonV2Result(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_task",
		label: "v2 task",
		definition: defineTool({
			name: "team_agency_task",
			description: "v2 任务台账（新文件 teamRoot/tasks-v2.jsonl；旧 tasks.md 不读不写不删；新编号 t-1 起）。action=start（coordinator：team, role, brief；assigneeRole 不得为 coordinator；同角色最多 1 条 open 任务；校验角色现任非空；落账后经 v2 delivery 投递任务书给该角色现任会话——冷则 resume，含目标/输入/产出验收/请回执“收到 t-N”；投递失败记录 delivery refused 并按系统 abandoned 回滚释放角色锁，返回 delivery-failed，不换人/不伪装失联）/ done（仅任务绑定的原 assigneeSessionId 可调用；team, taskId, result；重复相同 done 幂等 no-op，不同结果或已 abandoned 拒绝；done 后经 delivery 通知 coordinator，通知失败不重开）/ abandon（coordinator；team, taskId, reason?；仅当宿主核实绑定的 assignee session 不存在/不可恢复或读取错误——agents.get 无活动代理且 observeSession 报 NotFound/Corruption/读取错误，或 listSessions 回退证明缺失/读取错误；冷但可读/慢/no-reply/单次工具报错不算；记录证据，不计 done）/ get（coordinator 或该任务绑定 assignee；返回 task/brief/result/状态/事件时间线/投递记录）。open 任务会使 inFlightTasks 阻止该角色换人/清岗/删角色与团队删除。",
			parameters: {
				action: { type: "string", required: true, enum: ["start", "done", "abandon", "get"], description: "start / done / abandon / get。" },
				team: { type: "string", required: true, description: "团队名（已存在）。" },
				role: { type: "string", description: "start 必填：目标任务角色名（不能是 coordinator）。" },
				brief: { type: "string", description: "start 必填：任务书正文（可含换行/分隔符/超长文本；JSONL 安全转义）。" },
				taskId: { type: "string", description: "done/abandon/get 必填：任务号 t-N。" },
				result: { type: "string", description: "done 必填：结果文本。" },
				reason: { type: "string", description: "abandon 可选：原因说明（证据由宿主核实生成）。" },
			},
			output: textOutput(),
			timeoutMs: 120000,
			async execute(args, exec) {
				const result = await runTaskAction({
					core: runtime.core, taskStore: runtime.taskStore, delivery: runtime.delivery,
					agents: runtime.agents, sessionQuery: runtime.sessionQuery,
					args, caller: callerOf(exec), signal: exec?.signal,
				});
				return formatTaskResult(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_handoff",
		label: "v2 handoff",
		definition: defineTool({
			name: "team_agency_handoff",
			description: "v2 交接文档（AGC = agent-generated content；teamRoot/reference/handoff-template.md 六项证据向模板；teamRoot/handoff/ 新目录；旧 handoff-*.md 不读不动）。action=submit（当前角色现任成员；team, role, content, notes?；content 必须含六项硬节 Changed / Verified / Not verified / Open questions / Repository / Next action 且去除注释后各节非空，可选 Notes；插件在文档头部自动写入事实（team/role/前任现任/时间/version/open tasks，从 roster 与 task store 读取），作者不要手改；同一 team/role 复用 handoffId 并递增 version；返回 handoffId+version+digest）/ deliver（该队 coordinator；team, handoffId, targetSessionId 或 targetRole；校验目标为团队现任成员/角色现任；绑定最新版本并记录，经 delivery 通知目标“请阅读 handoff <id>；对照 Repository 与任务记录核验，发现不一致先报告”）/ read（仅 deliver 绑定的目标新成员可读，coordinator/原作者/其他成员不可读除非自身被绑定；team, handoffId；返回绑定版本完整文档（头部事实插件生成 + 正文）+元数据，校验内容 sha256，记录已读回执 ack（版本/时间）；read 重验现任；软门，不硬门禁）。",
			parameters: {
				action: { type: "string", required: true, enum: ["submit", "deliver", "read"], description: "submit / deliver / read。" },
				team: { type: "string", required: true, description: "团队名（已存在）。" },
				role: { type: "string", description: "submit 必填：提交者角色名（调用者须为该角色现任）。" },
				content: { type: "string", description: "submit 必填：AGC 正文 markdown（六项硬节 Changed / Verified / Not verified / Open questions / Repository / Next action 必须存在且非空；不要写插件生成的头部事实）。" },
				notes: { type: "string", description: "submit 可选：作者说明/备注（写入 Notes 节；与 content 内可选 Notes 并存）。" },
				handoffId: { type: "string", description: "deliver/read 必填：handoff id 如 h-1。" },
				targetRole: { type: "string", description: "deliver 可选：目标角色名（取其现任）；与 targetSessionId 至少给一个。" },
				targetSessionId: { type: "string", description: "deliver 可选：目标会话 id（须为团队现任成员）；与 targetRole 至少给一个。" },
			},
			output: textOutput(),
			timeoutMs: 120000,
			async execute(args, exec) {
				const result = await runHandoffAction({
					core: runtime.core, handoffStore: runtime.handoffStore, taskStore: runtime.taskStore, delivery: runtime.delivery,
					args, caller: callerOf(exec), signal: exec?.signal,
				});
				return formatHandoffResult(result);
			},
		}),
	});

	definitions.push({
		name: "team_agency_status",
		label: "v2 status",
		definition: defineTool({
			name: "team_agency_status",
			description: "v2 只读状态卡（不含旧 pending/forensics/形态/alerting）：列出我所在团队或指定 team 的团队信息、角色/现任/vacant、会话活/冷、在飞 open 任务（taskId/assignee/绑定会话/开始时间）；任务看门狗与上下文水位仍为占位（第三步接入）。view=compact 按行分页（limit 默认 8、cursor 偏移）；action=help 返回 v2 工具帮助（含 task/handoff）。",
			parameters: {
				action: { type: "string", enum: ["help"], description: "help：v2 帮助（重写版）。省略为状态卡。" },
				team: { type: "string", description: "可选：指定团队名；省略列我现任的团队。" },
				view: { type: "string", enum: ["compact"], description: "compact：每行一个角色的紧凑视图（分页）。" },
				limit: { type: "integer", description: "compact 可选：每页行数（1–50，默认 8）。" },
				cursor: { type: "integer", description: "compact 可选：行偏移游标（非负整数，默认 0）。" },
			},
			output: textOutput(),
			timeoutMs: 60000,
			async execute(args, exec) {
				const result = await runStatus({ core: runtime.core, taskStore: runtime.taskStore, args, caller: callerOf(exec), agents: runtime.agents });
				return formatStatusResult(result);
			},
		}),
	});

	return definitions;
}

/**
 * Feature-flagged v2 entry: register only the eight v2 tools and touch only the
 * new data files. Called from lib/index.js apply() when TEAM_AGENCY_V2=1.
 */
export function applyV2(ctx) {
	const runtime = createV2Runtime({ ctx });
	for (const entry of buildV2ToolDefinitions(runtime)) {
		ctx.effect(() => ctx.tools.register(entry.definition), `team-agency-v2: ${entry.label}`);
	}
	// Register the duty section through the host's documented prompt service. With
	// ctx.inject (same pattern as dsh-mcp-client) the registration is attached to
	// our plugin scope and retried until systemPrompt is available; attachDutySection
	// is idempotent if the service was already resolved during createV2Runtime.
	if (runtime.dutyStore !== null) {
		if (typeof ctx?.inject === "function") {
			ctx.inject(["systemPrompt"], (inner) => {
				runtime.attachDutySection(inner.systemPrompt);
			});
		} else if (runtime.dutySection === null && typeof runtime.systemPrompt?.section === "function") {
			runtime.attachDutySection(runtime.systemPrompt);
		}
	}
	return runtime;
}
