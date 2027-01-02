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

	async function sessionExists(sessionId) {
		if (typeof agents?.get === "function") {
			const live = agents.get(sessionId);
			if (live !== undefined && live !== null) return true;
		}
		if (typeof sessionQuery?.listSessions !== "function") return false;
		const records = await sessionQuery.listSessions();
		return Array.isArray(records) && records.some((record) => record?.header?.id === sessionId);
	}

	const core = options.core ?? createTeamCore({
		dataFile,
		sessionExists,
		...(options.inFlightTasks === undefined ? {} : { inFlightTasks: options.inFlightTasks }),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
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
	return { ctx, home, dataFile, authFile, core, authStore, delivery, get, agents, sessionQuery, confirmTimeoutMs: options.confirmTimeoutMs ?? 180000 };
}

function textOutput() {
	return {
		schema: { type: "string" },
		render: (_args, value) => [{ type: "text", text: wellFormed(String(value)) }],
	};
}

/** Build the six v2 tool definitions bound to one runtime. */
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
			description: "v2 团队管理（coordinator-only 写）。action=create（team 团队名或 name、teamRoot、contextMode?、topology?；创建者自动成为该队 coordinator；不接受 instructions）/ delete（team；经 userQuestions 人工确认「确认删除」，取消/超时/无确认服务均不删；确认期任何变更 core 拒绝并报告原因）/ add-role（team, role）/ remove-role（team, role）/ set-role（team, role, sessionId；sessionId 必须真实存在；禁 coordinator）/ clear-role（team, role；禁 coordinator）。跨队非该队 coordinator 一律拒绝。block-member/unblock-member 留到第三步。",
			parameters: {
				action: { type: "string", required: true, enum: [...TEAM_V2_ACTIONS], description: "create / delete / add-role / remove-role / set-role / clear-role。" },
				team: { type: "string", description: "团队名（create 时为团队名，也可用 name；其余动作必填）。" },
				name: { type: "string", description: "create 可选：团队名（与 team 同义；不能同时给不同的值）。" },
				teamRoot: { type: "string", description: "create 必填：teamRoot 绝对路径。" },
				contextMode: { type: "string", enum: ["compact", "handoff-alert"], description: "create 可选：上下文模式（默认 compact）。" },
				topology: { type: "json", description: "create 可选：{mode:\"all\"} 或 {mode:\"custom\",edges:[{from,to}]}。" },
				role: { type: "string", description: "add-role / remove-role / set-role / clear-role 必填：角色名。" },
				sessionId: { type: "string", description: "set-role 必填：目标会话 id（必须真实存在；不能设为 coordinator）。" },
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
		name: "team_agency_status",
		label: "v2 status",
		definition: defineTool({
			name: "team_agency_status",
			description: "v2 最小只读状态卡（不含旧 pending/forensics/形态/alerting）：列出我所在团队或指定 team 的团队信息、角色/现任/vacant、会话活/冷；任务看门狗与上下文水位当前为占位（第三步接入）。view=compact 按行分页（limit 默认 8、cursor 偏移）；action=help 返回 v2 工具帮助。",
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
				const result = await runStatus({ core: runtime.core, args, caller: callerOf(exec), agents: runtime.agents });
				return formatStatusResult(result);
			},
		}),
	});

	return definitions;
}

/**
 * Feature-flagged v2 entry: register only the six v2 tools and touch only the
 * new data files. Called from lib/index.js apply() when TEAM_AGENCY_V2=1.
 */
export function applyV2(ctx) {
	const runtime = createV2Runtime({ ctx });
	for (const entry of buildV2ToolDefinitions(runtime)) {
		ctx.effect(() => ctx.tools.register(entry.definition), `team-agency-v2: ${entry.label}`);
	}
	return runtime;
}
