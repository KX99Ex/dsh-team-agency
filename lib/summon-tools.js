// F6 summon shell (t-84): tool definition + argument validation + workspace discovery +
// preview/confirm bridge + error codes. The lifecycle core is injected; this module does
// not import ./lifecycle.js, so it can be unit-tested with a stub and wired after A2.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { describeError, wellFormed, askDialog } from "./shared.js";

export const SUMMON_ACTIONS = ["create", "workspaces", "list", "get", "retire", "resume", "remove"];
export const SUMMON_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/u;
export const SUMMON_CONFIRM_TIMEOUT_MS = 180000;
export const SUMMON_LIMIT_DEFAULT = 10;
export const SUMMON_LIMIT_MAX = 20;

function fail(code, message) { return { ok: false, error: { code, message } }; }
function normalizeError(error, fallbackCode) {
	const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : fallbackCode;
	const message = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : describeError(error);
	return { code, message };
}
function nonEmptyString(value) { return typeof value === "string" && value.trim() !== ""; }
function readPaging(args, allowedExtra = []) {
	const limit = args.limit === undefined || args.limit === null || args.limit === "" ? SUMMON_LIMIT_DEFAULT : args.limit;
	if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > SUMMON_LIMIT_MAX) {
		return { error: fail("invalid-args", `limit 必须是 1..${SUMMON_LIMIT_MAX} 的整数（默认 ${SUMMON_LIMIT_DEFAULT}）。`).error };
	}
	const cursor = args.cursor === undefined || args.cursor === null || args.cursor === "" ? 0 : args.cursor;
	if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0) {
		return { error: fail("invalid-args", "cursor 必须是非负整数（默认 0）。").error };
	}
	return { value: { limit, cursor } };
}

/** Strict argument validation for all summon actions. */
export function validateSummonArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: fail("invalid-args", "summon 参数必须是对象。").error };
	const action = typeof args.action === "string" ? args.action : "";
	if (!SUMMON_ACTIONS.includes(action)) return { error: fail("invalid-action", `action 必须是闭集 ${SUMMON_ACTIONS.join(" / ")} 之一。`).error };
	const keys = Object.keys(args).filter((key) => key !== "action");
	const allowedByAction = {
		create: ["name", "workspaceId", "preset", "provider", "model"],
		workspaces: ["scope", "limit", "cursor"],
		list: ["scope", "limit", "cursor"],
		get: ["name", "sessionId", "scope"],
		retire: ["name", "sessionId"],
		resume: ["name", "sessionId"],
		remove: ["name", "sessionId"],
	};
	const allowed = allowedByAction[action];
	const forbidden = keys.filter((key) => !allowed.includes(key));
	if (forbidden.length > 0) {
		const hint = action === "create" && forbidden.some((key) => ["cwd", "path", "sessionId", "team", "permission", "autoApprove", "initialMessage", "roles"].includes(key))
			? "create 不接受 cwd / path / sessionId / team / permission / autoApprove / 初始指令；只接受现有 workspaceId。"
			: `action=${action} 不接受字段 ${forbidden.join("、")}。`;
		return { error: fail("invalid-args", hint).error };
	}
	if (action === "create") {
		if (!nonEmptyString(args.name) || !SUMMON_NAME_RE.test(args.name.trim())) return { error: fail("invalid-args", "create 需要合法 name：[a-z][a-z0-9-]{0,31}。").error };
		if (!nonEmptyString(args.workspaceId)) return { error: fail("workspace-required", "create 必须给现有 workspaceId（不接受 cwd/path，也不创建新工作区）。").error };
		if (args.preset !== undefined && args.preset !== null && !nonEmptyString(args.preset)) return { error: fail("invalid-args", "preset 必须是非空字符串。").error };
		const hasProvider = args.provider !== undefined && args.provider !== null && args.provider !== "";
		const hasModel = args.model !== undefined && args.model !== null && args.model !== "";
		if (hasProvider !== hasModel) return { error: fail("invalid-args", "provider 与 model 必须同时给（完整 provider+model），不能只给一个。").error };
		if (hasProvider && (!nonEmptyString(args.provider) || !nonEmptyString(args.model))) return { error: fail("invalid-args", "provider 与 model 必须是非空字符串。").error };
		return { value: { action, name: args.name.trim(), workspaceId: args.workspaceId.trim(), ...(args.preset ? { preset: args.preset.trim() } : {}), ...(hasProvider ? { provider: args.provider.trim(), model: args.model.trim() } : {}) } };
	}
	if (action === "workspaces" || action === "list") {
		const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
		if (action === "workspaces" && scope !== "workspace" && scope !== "all") return { error: fail("invalid-args", "workspaces.scope 只支持 workspace（默认）或 all（跨项目需人类确认）。").error };
		if (action === "list" && scope !== "workspace" && scope !== "profile") return { error: fail("invalid-args", "list.scope 只支持 workspace（默认）或 profile（需可见性确认）。").error };
		const paging = readPaging(args);
		if (paging.error !== undefined) return { error: paging.error };
		return { value: { action, scope, ...paging.value } };
	}
	if (action === "get") {
		const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
		if (scope !== "workspace" && scope !== "profile") return { error: fail("invalid-args", "get.scope 只支持 workspace（默认）或 profile（跨工作区需确认）。").error };
		const hasName = nonEmptyString(args.name);
		const hasSid = nonEmptyString(args.sessionId);
		if (hasName === hasSid) return { error: fail("invalid-args", "action=get 必须且只能给 name 或 sessionId 之一。").error };
		return { value: { action, scope, ...(hasName ? { name: args.name.trim() } : { sessionId: args.sessionId.trim() }) } };
	}
	// get / retire / resume / remove: exactly one of name / sessionId
	const hasName = nonEmptyString(args.name);
	const hasSid = nonEmptyString(args.sessionId);
	if (hasName === hasSid) return { error: fail("invalid-args", `action=${action} 必须且只能给 name 或 sessionId 之一。`).error };
	return { value: { action, ...(hasName ? { name: args.name.trim() } : { sessionId: args.sessionId.trim() }) } };
}

function describePreview(preview) {
	if (preview === null || typeof preview !== "object") return String(preview ?? "");
	const lines = ["请确认本次操作："];
	const add = (label, value) => { if (value !== undefined && value !== null && value !== "") lines.push(`${label}：${value}`); };
	add("action", preview.action);
	add("name", preview.name);
	add("sessionId", preview.id ?? preview.sessionId);
	add("team", preview.team); add("role", preview.role);
	add("workspaceId", preview.workspaceId);
	add("mainDirectory", preview.mainDirectory);
	if (Array.isArray(preview.resources)) add("resources", preview.resources.join(", "));
	else add("resources", preview.resources);
	if (preview.permission !== null && typeof preview.permission === "object") add("permission", `${preview.permission.sandbox ?? "?"} + ${preview.permission.approval ?? "?"}`);
	else add("permission", preview.permission);
	if (preview.model !== null && typeof preview.model === "object") add("model", `${preview.model.provider ?? "?"}/${preview.model.model ?? "?"}`);
	else add("model", preview.model);
	add("preset", preview.preset); add("createdBy", preview.createdBy); add("desired", preview.desired); add("generation", preview.generation);
	add("scope", preview.scope);
	if (typeof preview.detail === "string" && preview.detail.trim() !== "") lines.push("", preview.detail);
	return lines.join("\n");
}

/** Build the confirm(preview) callback handed to the lifecycle core. Only a human "确认" yields true. */
export function buildSummonConfirm(ctx, exec, overrideConfirm = undefined) {
	return async (preview) => {
		if (typeof overrideConfirm === "function") return (await overrideConfirm(preview)) === true;
		const userQuestions = ctx?.get?.("userQuestions");
		if (userQuestions === undefined || userQuestions === null || typeof userQuestions.ask !== "function") return false;
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, SUMMON_CONFIRM_TIMEOUT_MS);
		timer.unref?.();
		const forward = () => controller.abort();
		exec?.signal?.addEventListener?.("abort", forward);
		try {
			const shortTitle = `确认 summon 操作：${preview?.action ?? "?"}${preview?.name ? ` ${preview.name}` : preview?.id ? ` ${preview.id}` : ""}？`;
			const answer = await askDialog(userQuestions, {
				questions: [{
					id: "team-summon",
					header: "团队工具确认",
					question: wellFormed(shortTitle),
					detail: wellFormed(`${describePreview(preview)}\n\n只有明确选择「确认」才继续；取消/超时/无确认服务均不执行。`),
					options: [
						{ label: "确认", description: "按以上内容执行本次操作" },
						{ label: "取消", description: "不执行，零写入" },
					],
				}],
				agent: exec?.agent,
				signal: controller.signal,
			});
			const item = Array.isArray(answer?.answers) ? answer.answers.find((entry) => entry?.id === "team-summon") : undefined;
			return Array.isArray(item?.selected) && item.selected[0] === "确认";
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			exec?.signal?.removeEventListener?.("abort", forward);
		}
	};
}

function workspaceRegistryOf(ctx, extras) {
	return extras?.workspaceRegistry ?? ctx?.get?.("workspaceRegistry");
}
function workspaceIdOf(ws) {
	if (typeof ws === "string") return ws;
	return ws !== null && typeof ws === "object" ? (ws.id ?? ws.workspaceId ?? ws.key ?? "") : "";
}
function workspaceMainDirectoryOf(registry, ws) {
	if (ws === null || typeof ws !== "object") return "";
	try {
		if (registry?.environments?.mainDirectory && ws.defaultEnvironmentId && typeof registry.environments.mainDirectory === "function") {
			const dir = registry.environments.mainDirectory(ws.defaultEnvironmentId);
			if (typeof dir === "string" && dir !== "") return dir;
		}
	} catch { /* fall through */ }
	return typeof ws.mainDirectory === "string" ? ws.mainDirectory : (typeof ws.path === "string" ? ws.path : "");
}
function workspaceSummary(registry, ws) {
	return { workspaceId: workspaceIdOf(ws), title: ws?.title ?? ws?.name ?? "", mainDirectory: workspaceMainDirectoryOf(registry, ws) };
}
async function resolveCurrentWorkspace(registry, sessionId) {
	if (registry === undefined || registry === null) return undefined;
	if (sessionId !== undefined && typeof registry.resolveBySession === "function") {
		try {
			const resolved = await registry.resolveBySession(sessionId);
			if (resolved !== undefined && resolved !== null) return resolved;
		} catch { /* fall through */ }
	}
	return undefined;
}
function paginate(list, limit, cursor) {
	const total = list.length;
	const items = list.slice(cursor, cursor + limit);
	const nextCursor = cursor + items.length < total ? cursor + items.length : null;
	return { items, total, nextCursor };
}

/**
 * Execute one summon action against injected lifecycle + workspace registry.
 * @returns {Promise<{ok:true, ...}|{ok:false,error:{code,message}}>}
 */
export async function runSummonAction({ args, ctx, policy, lifecycle, workspaceRegistry, confirm, exec } = {}) {
	const validated = validateSummonArgs(args);
	if (validated.error !== undefined) return { ok: false, error: validated.error };
	const input = validated.value;
	const ask = buildSummonConfirm(ctx, exec, confirm);
	const registry = workspaceRegistryOf(ctx, { workspaceRegistry });
	const selfId = exec?.agent?.id;
	try {
		if (input.action === "create") {
			if (lifecycle === undefined || lifecycle === null || typeof lifecycle.createResident !== "function") return fail("unsupported", "宿主/插件未提供 lifecycle.createResident（生命周期未启用）。");
			const payload = { name: input.name, workspaceId: input.workspaceId, ...(input.preset ? { preset: input.preset } : {}), ...(input.provider ? { provider: input.provider, model: input.model } : {}) };
			const record = await lifecycle.createResident(payload, exec, ask);
			return { ok: true, record };
		}
		if (input.action === "workspaces") {
			if (registry === undefined || registry === null || typeof registry.list !== "function") return fail("unsupported", "宿主没有 workspaceRegistry.list（无法发现工作区）。");
			const allRaw = await registry.list();
			const all = Array.isArray(allRaw) ? allRaw : [];
			if (input.scope === "all") {
				const approved = await ask({ action: "workspaces", scope: "all", detail: `请求列出全部工作区（跨项目，共 ${all.length} 个）；请确认范围。` });
				if (approved !== true) return fail("confirmation-denied", "跨项目工作区发现需要人类明确确认；已取消，未返回其他工作区。");
			}
			let list;
			if (input.scope === "all") list = all;
			else {
				const current = await resolveCurrentWorkspace(registry, selfId);
				const currentId = workspaceIdOf(current);
				if (currentId === "") return fail("workspace-unavailable", "无法从当前会话解析工作区；跨项目列表需要显式 scope=all 且经人确认。");
				list = all.filter((ws) => workspaceIdOf(ws) === currentId);
			}
			const page = paginate(list.map((ws) => workspaceSummary(registry, ws)), input.limit, input.cursor);
			return { ok: true, kind: "workspaces", ...page };
		}
		if (lifecycle === undefined || lifecycle === null || typeof lifecycle.listResidents !== "function") return fail("unsupported", "宿主/插件未提供 lifecycle.listResidents（生命周期未启用）。");
		if (input.action === "list") {
			const allRaw = lifecycle.listResidents();
			const all = Array.isArray(allRaw) ? allRaw : [];
			if (input.scope === "profile") {
				const approved = await ask({ action: "list", scope: "profile", detail: `请求列出当前 profile 的全部 resident（共 ${all.length} 个）；请确认可见范围。` });
				if (approved !== true) return fail("confirmation-denied", "profile 范围 resident 列表需要人类明确确认；已取消。");
			}
			let list = all;
			if (input.scope !== "profile") {
				const current = await resolveCurrentWorkspace(registry, selfId);
				const currentId = workspaceIdOf(current);
				if (currentId === "") return fail("workspace-unavailable", "无法从当前会话解析工作区；跨工作区列表请显式 scope=profile 并确认。");
				list = all.filter((record) => record?.workspaceId === currentId);
			}
			const page = paginate(list, input.limit, input.cursor);
			return { ok: true, kind: "residents", ...page };
		}
		if (input.action === "get") {
			const all = lifecycle.listResidents();
			const list = Array.isArray(all) ? all : [];
			let record;
			if (input.sessionId !== undefined) record = list.find((entry) => entry?.id === input.sessionId);
			else {
				if (typeof lifecycle.resolveResident !== "function") return fail("unsupported", "lifecycle.resolveResident 不可用。");
				const id = lifecycle.resolveResident(input.name);
				if (typeof id === "string" && id !== "") record = list.find((entry) => entry?.id === id);
			}
			if (record === undefined) return fail("not-found", `未找到 resident ${input.name ?? input.sessionId}。`);
			if (input.scope === "profile") {
				const approved = await ask({ action: "get", scope: "profile", name: input.name, sessionId: input.sessionId, detail: `目标 resident 位于工作区 ${record.workspaceId ?? "（未知）"}；跨工作区查看需要确认可见范围。` });
				if (approved !== true) return fail("confirmation-denied", "跨工作区 resident get 需要人类明确确认；已取消。");
			} else {
				const current = await resolveCurrentWorkspace(registry, selfId);
				const currentId = workspaceIdOf(current);
				if (currentId === "") return fail("workspace-unavailable", "无法从当前会话解析工作区；跨工作区 get 请显式 scope=profile 并确认。");
				if (record.workspaceId !== currentId) return fail("scope-denied", "目标 resident 不在当前工作区；跨工作区 get 请显式 scope=profile 并确认。");
			}
			return { ok: true, record };
		}
		const method = input.action === "retire" ? "retireResident" : input.action === "resume" ? "resumeResident" : "removeResident";
		if (typeof lifecycle[method] !== "function") return fail("unsupported", `lifecycle.${method} 不可用。`);
		const request = input.name !== undefined ? { name: input.name } : { sessionId: input.sessionId };
		const record = await lifecycle[method](request, exec, ask);
		return { ok: true, record };
	} catch (error) {
		return { ok: false, error: normalizeError(error, "lifecycle-error") };
	}
}

/** One resident's tool-facing row: the same template for get/create/… records and list items. */
function residentSummary(record) {
	const r = record !== null && typeof record === "object" ? record : {};
	const fields = [
		`name=${r.name ?? "-"}`,
		`id=${r.id ?? "-"}`,
		`workspaceId=${r.workspaceId ?? "-"}`,
		`desired=${r.desired ?? "-"}`,
		`actual=${r.actual ?? "-"}`,
		`owner=${r.owner ?? "-"}`,
	];
	if (r.generation !== undefined && r.generation !== null) fields.push(`generation=${r.generation}`);
	if (r.autoRevive !== undefined) fields.push(`auto=${r.autoRevive === true}`);
	if (r.error !== undefined && r.error !== null) fields.push(`error=${r.error}`);
	if (r.nextAt !== undefined && r.nextAt !== null) fields.push(`nextAt=${r.nextAt}`);
	if (r.stage !== undefined && r.stage !== null && r.stage !== "") fields.push(`stage=${r.stage}`);
	if (r.preset !== undefined && r.preset !== null && r.preset !== "") fields.push(`preset=${r.preset}`);
	if (r.permission !== undefined && r.permission !== null) fields.push(`permission=${typeof r.permission === "object" ? `${r.permission.sandbox ?? "?"}+${r.permission.approval ?? "?"}` : r.permission}`);
	if (r.model !== undefined && r.model !== null) fields.push(`model=${typeof r.model === "object" ? `${r.model.provider ?? "?"}/${r.model.model ?? "?"}` : r.model}`);
	if (r.mainDirectory !== undefined && r.mainDirectory !== null && r.mainDirectory !== "") fields.push(`mainDirectory=${r.mainDirectory}`);
	return fields.join(" · ");
}

export function formatSummonResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const error = result.error;
		const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "error";
		const message = error !== null && typeof error === "object" && typeof error.message === "string" && error.message !== ""
			? error.message
			: (typeof error === "string" && error !== "" ? error : (error instanceof Error && error.message !== "" ? error.message : "未知错误"));
		return `summon 失败 [${code}]：${message}`;
	}
	if (Array.isArray(result.items)) {
		const lines = [`summon ${result.items.length === 0 ? "（无结果）" : `共 ${result.items.length} 条 / 总计 ${result.total} 条`}`];
		for (const item of result.items) {
			if (item === null || typeof item !== "object") {
				lines.push(`- ${String(item)}`);
				continue;
			}
			// The list action carries its row kind explicitly; fall back to resident-only
			// identity fields for callers that build results without `kind` (workspace rows
			// have only workspaceId/title/mainDirectory).
			const isResident = result.kind === "residents" || (result.kind === undefined
				&& (item.name !== undefined || item.id !== undefined || item.desired !== undefined || item.actual !== undefined || item.owner !== undefined));
			if (isResident) lines.push(`- ${residentSummary(item)}`);
			else lines.push(`- workspaceId=${item.workspaceId ?? "-"} · ${item.title ?? ""} · ${item.mainDirectory ?? ""}`);
		}
		if (result.nextCursor !== null && result.nextCursor !== undefined) lines.push(`下一页：cursor=${result.nextCursor}`);
		return lines.join("\n");
	}
	if (result.record !== undefined) {
		return `summon 成功：${residentSummary(result.record)}`;
	}
	return "summon 完成。";
}

export const SUMMON_TOOL_DESCRIPTION = "团队常驻 resident 管理。create 仅接受现有 workspaceId + name（可选 preset 或完整 provider+model；拒绝 cwd/path/sessionId/team 等）；workspaces 只读发现已有工作区（默认当前，scope=all 跨项目需确认）；list 默认当前工作区，scope=profile 需确认；get 用 name 或 sessionId；retire/resume/remove 需人类确认。create 成功后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。";

export const SUMMON_TOOL_PARAMETERS = {
	action: { type: "string", required: true, enum: SUMMON_ACTIONS, description: "create / workspaces / list / get / retire / resume / remove" },
	name: { type: "string", description: "resident 名（create 必填，[a-z][a-z0-9-]{0,31}）；get/retire/resume/remove 与 sessionId 二选一" },
	workspaceId: { type: "string", description: "create 必填：现有工作区 id（不接受路径）" },
	preset: { type: "string", description: "create 可选：preset id" },
	provider: { type: "string", description: "create 可选：与 model 同时给" },
	model: { type: "string", description: "create 可选：与 provider 同时给" },
	scope: { type: "string", description: "workspaces: workspace（默认）|all（跨项目需确认）；list: workspace（默认）|profile（需确认）" },
	sessionId: { type: "string", description: "get/retire/resume/remove：与 name 二选一" },
	limit: { type: "number", description: "workspaces/list 分页条数（1..20，默认 10）" },
	cursor: { type: "number", description: "workspaces/list 分页游标（非负整数，默认 0）" },
};

export function createSummonToolDefinition({ ctx, policy, lifecycle, workspaceRegistry, confirm } = {}) {
	return defineTool({
		name: "team_agency_summon",
		description: SUMMON_TOOL_DESCRIPTION,
		parameters: SUMMON_TOOL_PARAMETERS,
		output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: wellFormed(String(value)) }] },
		timeoutMs: 60000,
		async execute(args, exec) {
			const result = await runSummonAction({ args, ctx, policy, lifecycle, workspaceRegistry, confirm, exec });
			return wellFormed(formatSummonResult(result));
		},
	});
}

/** Register the tool on a tools service (called from index once A2 lifecycle is wired). */
export function registerSummonTool(ctx, extras = {}) {
	return ctx.effect(() => ctx.tools.register(createSummonToolDefinition({ ctx, ...extras })), "team-agency: summon tool");
}
