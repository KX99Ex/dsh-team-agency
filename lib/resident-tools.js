// t-171 (0.10.1): resident lifecycle / query helpers now hosted under
// team_agency_roster. team_agency_summon keeps ONLY `create` (it is the only
// action that mints a new session); everything else — resident list/get,
// retire/resume/remove, workspace discovery, session listing and assign/unassign
// — lives on the roster. No lifecycle.js import here: the surface stays
// unit-testable with an injected lifecycle stub.

import { describeError, wellFormed, askDialog } from "./shared.js";
import { findResidentBinding, findResidentBindings } from "./resident-team.js";

export const RESIDENT_CONFIRM_TIMEOUT_MS = 180000;
export const RESIDENT_LIMIT_DEFAULT = 10;
export const RESIDENT_LIMIT_MAX = 20;

function fail(code, message) { return { ok: false, error: { code, message } }; }
function normalizeError(error, fallbackCode) {
	const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : fallbackCode;
	const message = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : describeError(error);
	return { code, message };
}
function nonEmptyString(value) { return typeof value === "string" && value.trim() !== ""; }

export function readResidentPaging(args) {
	const limit = args.limit === undefined || args.limit === null || args.limit === "" ? RESIDENT_LIMIT_DEFAULT : args.limit;
	if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > RESIDENT_LIMIT_MAX) {
		return { error: fail("invalid-args", `limit 必须是 1..${RESIDENT_LIMIT_MAX} 的整数（默认 ${RESIDENT_LIMIT_DEFAULT}）。`).error };
	}
	const cursor = args.cursor === undefined || args.cursor === null || args.cursor === "" ? 0 : args.cursor;
	if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0) {
		return { error: fail("invalid-args", "cursor 必须是非负整数（默认 0）。").error };
	}
	return { value: { limit, cursor } };
}

function paginate(list, limit, cursor) {
	const total = list.length;
	const items = list.slice(cursor, cursor + limit);
	const nextCursor = cursor + items.length < total ? cursor + items.length : null;
	return { items, total, nextCursor };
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
	if (preview.permission !== null && typeof preview.permission === "object") add("permission", `${preview.permission.sandbox ?? "?"} + ${preview.permission.approval ?? "?"}`);
	if (preview.model !== null && typeof preview.model === "object") add("model", `${preview.model.provider ?? "?"}/${preview.model.model ?? "?"}`);
	add("preset", preview.preset); add("createdBy", preview.createdBy); add("desired", preview.desired); add("generation", preview.generation);
	add("scope", preview.scope);
	if (typeof preview.detail === "string" && preview.detail.trim() !== "") lines.push("", preview.detail);
	return lines.join("\n");
}

/** Human confirmation bridge for resident lifecycle actions (same fail-closed semantics as before). */
export function buildResidentConfirm(ctx, exec, overrideConfirm = undefined) {
	return async (preview) => {
		if (typeof overrideConfirm === "function") return (await overrideConfirm(preview)) === true;
		const userQuestions = ctx?.get?.("userQuestions");
		if (userQuestions === undefined || userQuestions === null || typeof userQuestions.ask !== "function") return false;
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, RESIDENT_CONFIRM_TIMEOUT_MS);
		timer.unref?.();
		const forward = () => controller.abort();
		exec?.signal?.addEventListener?.("abort", forward);
		try {
			const shortTitle = `确认 resident 操作：${preview?.action ?? "?"}${preview?.name ? ` ${preview.name}` : preview?.id ? ` ${preview.id}` : ""}？`;
			const answer = await askDialog(userQuestions, {
				questions: [{
					id: "team-resident-lifecycle",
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
			const item = Array.isArray(answer?.answers) ? answer.answers.find((entry) => entry?.id === "team-resident-lifecycle") : undefined;
			return Array.isArray(item?.selected) && item.selected[0] === "确认";
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			exec?.signal?.removeEventListener?.("abort", forward);
		}
	};
}

// ---------------------------------------------------------------------------
// workspace registry helpers (read-only discovery; moved from the old summon surface)
// ---------------------------------------------------------------------------
export function workspaceRegistryOf(ctx, extras = {}) {
	return extras?.workspaceRegistry ?? ctx?.get?.("workspaceRegistry");
}
export function workspaceIdOf(ws) {
	if (typeof ws === "string") return ws;
	return ws !== null && typeof ws === "object" ? (ws.id ?? ws.workspaceId ?? ws.key ?? "") : "";
}
export function workspaceMainDirectoryOf(registry, ws) {
	if (ws === null || typeof ws !== "object") return "";
	try {
		if (registry?.environments?.mainDirectory && ws.defaultEnvironmentId && typeof registry.environments.mainDirectory === "function") {
			const dir = registry.environments.mainDirectory(ws.defaultEnvironmentId);
			if (typeof dir === "string" && dir !== "") return dir;
		}
	} catch { /* fall through */ }
	return typeof ws.mainDirectory === "string" ? ws.mainDirectory : (typeof ws.path === "string" ? ws.path : "");
}
export function workspaceSummary(registry, ws) {
	return { workspaceId: workspaceIdOf(ws), title: ws?.title ?? ws?.name ?? "", mainDirectory: workspaceMainDirectoryOf(registry, ws) };
}
export async function resolveCurrentWorkspace(registry, sessionId) {
	if (registry === undefined || registry === null) return undefined;
	if (sessionId !== undefined && typeof registry.resolveBySession === "function") {
		try {
			const resolved = await registry.resolveBySession(sessionId);
			if (resolved !== undefined && resolved !== null) return resolved;
		} catch { /* fall through */ }
	}
	return undefined;
}
async function allWorkspaces(registry) {
	if (registry === undefined || registry === null || typeof registry.list !== "function") return null;
	const raw = await registry.list();
	return Array.isArray(raw) ? raw : [];
}

/**
 * t-171 B6 (source ruling): resolve the caller's "current workspace" by REAL
 * membership, cwd only as the unbound fallback:
 *  1. caller is incumbent of a team role → the team's workspace directory(ies);
 *     if that maps to multiple workspace ids, prefer the caller's own session
 *     workspace binding when it is one of them ("多队任一即当前").
 *  2. no team binding → the caller session's workspace binding; otherwise map its
 *     cwd to workspace(s); a cwd shared by several workspaces is ambiguous
 *     (caller must specify workspaceId/team/scope=profile — never guess).
 */
async function callerWorkspaceContext({ ctx, policy, exec, registry } = {}) {
	const callerId = exec?.agent?.id;
	const view = typeof policy?.get === "function" ? policy.get() : null;
	const callerCwd = typeof exec?.agent?.session?.header?.cwd === "string" ? exec.agent.session.header.cwd : "";
	const list = await allWorkspaces(registry);
	const ids = new Set();
	const teamDirs = [];
	if (callerId !== undefined && callerId !== null) {
		for (const team of view?.teams ?? []) {
			const isMember = (team.roles ?? []).some((entry) => entry.current === callerId);
			if (!isMember) continue;
			const dir = typeof team.workspace === "string" ? team.workspace.trim() : "";
			if (dir !== "") teamDirs.push(dir);
		}
	}
	const idsForDir = (dir) => {
		if (list === null || dir === "") return [];
		return list.filter((ws) => workspaceMainDirectoryOf(registry, ws) === dir).map((ws) => workspaceIdOf(ws)).filter((id) => id !== "");
	};
	let bindingId = "";
	if (registry !== undefined && registry !== null && typeof registry.resolveBySession === "function" && callerId !== undefined) {
		try { bindingId = workspaceIdOf(await registry.resolveBySession(callerId)); } catch { bindingId = ""; }
	}
	let ambiguous = false;
	if (teamDirs.length > 0) {
		let unresolvedAmbiguous = false;
		for (const dir of teamDirs) {
			const mapped = idsForDir(dir);
			if (mapped.length === 0) continue;
			if (mapped.length === 1) { ids.add(mapped[0]); continue; }
			// One directory maps to several workspace ids: use the caller's own workspace
			// binding when it identifies one of them; otherwise DO NOT guess (do not add
			// the whole set) — default operations must refuse or ask for workspaceId/team.
			if (bindingId !== "" && mapped.includes(bindingId)) ids.add(bindingId);
			else unresolvedAmbiguous = true;
		}
		if (ids.size === 0) {
			if (bindingId !== "") ids.add(bindingId);
			// Team workspace dirs may not be registered main directories (path/case/slash
			// differences): fall back to the caller's cwd mapping — unique id only;
			// multiple ids mean ambiguous (never useCwdFilter over bound A/B sessions).
			else if (!unresolvedAmbiguous) {
				const mappedCwd = idsForDir(callerCwd);
				if (mappedCwd.length === 1) ids.add(mappedCwd[0]);
				else if (mappedCwd.length > 1) ambiguous = true;
			}
		}
		if (unresolvedAmbiguous) ambiguous = true;
	} else if (bindingId !== "") {
		ids.add(bindingId);
	} else {
		const mapped = idsForDir(callerCwd);
		if (mapped.length === 1) ids.add(mapped[0]);
		else if (mapped.length > 1) ambiguous = true;
	}
	return { ids: [...ids], callerCwd, ambiguous, bindingId, list, registry, idsForDir };
}

/** `team_agency_roster action=workspaces` — read-only workspace discovery (for summon create workspaceId / team workspace selection). */
export async function runWorkspacesQuery({ args, ctx, confirm, exec, workspaceRegistry, ask } = {}) {
	const registry = workspaceRegistryOf(ctx, { workspaceRegistry });
	const all = await allWorkspaces(registry);
	if (all === null) return fail("unsupported", "宿主没有 workspaceRegistry.list（无法发现工作区）。");
	const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
	if (scope !== "workspace" && scope !== "all") return fail("invalid-args", "workspaces.scope 只支持 workspace（默认）或 all（跨项目需人类确认）。");
	const paging = readResidentPaging(args);
	if (paging.error !== undefined) return { ok: false, error: paging.error };
	const confirmFn = typeof ask === "function" ? ask : buildResidentConfirm(ctx, exec, confirm);
	let list;
	if (scope === "all") {
		const approved = await confirmFn({ action: "workspaces", scope: "all", detail: `请求列出全部工作区（跨项目，共 ${all.length} 个）；请确认范围。` });
		if (approved !== true) return fail("confirmation-denied", "跨项目工作区发现需要人类明确确认；已取消，未返回其他工作区。可改用 scope=workspace 只看当前工作区，或重试并在确认框选「确认」。");
		list = all;
	} else {
		const current = await resolveCurrentWorkspace(registry, exec?.agent?.id);
		const currentId = workspaceIdOf(current);
		if (currentId === "") return fail("workspace-unavailable", "无法从当前会话解析工作区；可用 scope=all（会弹确认框）列出全部工作区。");
		list = all.filter((ws) => workspaceIdOf(ws) === currentId);
	}
	const page = paginate(list.map((ws) => workspaceSummary(registry, ws)), paging.value.limit, paging.value.cursor);
	return { ok: true, kind: "workspaces", ...page };
}

// ---------------------------------------------------------------------------
// resident list/get + lifecycle
// ---------------------------------------------------------------------------
export function decorateResident(record, view) {
	const bindings = findResidentBindings(view, record?.id);
	const first = bindings[0] ?? null;
	return { ...record, team: first?.team ?? null, role: first?.role ?? null, bindings };
}

function describeResident(record) {
	const r = record !== null && typeof record === "object" ? record : {};
	const fields = [
		`name=${r.name ?? "-"}`,
		`id=${r.id ?? "-"}`,
		`workspaceId=${r.workspaceId ?? "-"}`,
		`team=${r.team ?? "（无队）"}`,
		`role=${r.role ?? "（无）"}`,
		`desired=${r.desired ?? "-"}`,
		`actual=${r.actual ?? "-"}`,
		`owner=${r.owner ?? "-"}`,
	];
	if (Array.isArray(r.bindings) && r.bindings.length > 1) fields.push(`bindings=${r.bindings.map((b) => `${b.team}/${b.role}`).join("+")}`);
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

/** Same resident row template for summon create results and roster resident rows. */
export function residentSummary(record) {
	return describeResident(record);
}

export function formatResidentResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const code = result.error?.code ?? "error";
		const message = result.error?.message ?? "未知错误";
		return `resident 操作失败 [${code}]：${message}`;
	}
	if (Array.isArray(result.items)) {
		// workspaces → items is a workspace row; sessions → handled below before this
		// branch so a session page never falls through to the resident template.
		if (result.kind === "workspaces") {
			const lines = [`工作区列表（本页 ${result.items.length} 条 / 总计 ${result.total} 条）：`];
			for (const item of result.items) lines.push(`- workspaceId=${item.workspaceId ?? "-"} · ${item.title ?? ""} · ${item.mainDirectory ?? ""}`);
			if (result.nextCursor !== null && result.nextCursor !== undefined) lines.push(`下一页：cursor=${result.nextCursor}`);
			return lines.join("\n");
		}
		if (result.kind !== "sessions") {
			const lines = [`resident 列表（${result.items.length === 0 ? "0 条" : `本页 ${result.items.length} 条 / 总计 ${result.total} 条`}）：`];
			if (typeof result.message === "string" && result.message !== "") lines.push(result.message);
			for (const item of result.items) lines.push(`- ${describeResident(item)}`);
			if (result.nextCursor !== null && result.nextCursor !== undefined) lines.push(`下一页：cursor=${result.nextCursor}`);
			return lines.join("\n");
		}
	}
	if (result.record !== undefined) {
		return `resident 成功：${describeResident(result.record)}${typeof result.message === "string" && result.message !== "" ? `\n${result.message}` : ""}`;
	}
	if (Array.isArray(result.sessions) || result.kind === "sessions") {
		const sessions = Array.isArray(result.sessions) ? result.sessions : [];
		const lines = [`会话列表（本页 ${sessions.length} 条 / 总计 ${result.total ?? sessions.length} 条）：`];
		if (typeof result.message === "string" && result.message !== "") lines.push(result.message);
		for (const s of sessions) {
			const bindings = Array.isArray(s.bindings) ? s.bindings : [];
			const bindingText = bindings.length > 0
				? bindings.map((entry) => `${entry.team}/${entry.role}`).join("、")
				: (s.team ? `${s.team}/${s.role ?? "?"}` : "（无团队角色）");
			const state = s.live === true ? "live" : "offline";
			lines.push(`- ${s.id} · ${state}${s.running === true ? "（running）" : ""}${s.self === true ? " · 当前会话" : ""} · ${bindingText} · cwd=${s.cwd === undefined || s.cwd === null || s.cwd === "" ? "（未知）" : s.cwd}${s.title ? ` · ${s.title}` : ""}`);
		}
		if (result.nextCursor !== null && result.nextCursor !== undefined) lines.push(`下一页：cursor=${result.nextCursor}`);
		return lines.join("\n");
	}
	return "resident 操作完成。";
}

function residentIdOf(record) { return record?.id ?? record?.sessionId; }

async function resolveRecord(lifecycle, args) {
	const allRaw = lifecycle.listResidents();
	const list = Array.isArray(allRaw) ? allRaw : [];
	if (nonEmptyString(args.sessionId)) return list.find((entry) => entry?.id === args.sessionId.trim()) ?? null;
	if (nonEmptyString(args.name)) {
		if (typeof lifecycle.resolveResident === "function") {
			const id = lifecycle.resolveResident(args.name.trim());
			if (typeof id === "string" && id !== "") {
				const found = list.find((entry) => entry?.id === id);
				if (found !== undefined) return found;
			}
		}
		return list.find((entry) => entry?.name === args.name.trim()) ?? null;
	}
	return null;
}

function hintNoResident(scope, workspaceId) {
	return `找团队成员/角色/现任 session id 请用 team_agency_roster action=get（只读、不弹窗）；team_agency_roster action=resident-list 只列 resident（独立个体）。当前${scope === "profile" ? " profile" : `工作区 ${workspaceId ?? "（未知）"}`} 无 resident（共 0 条）；其它工作区可用 scope=profile（会弹确认框）或指定 workspaceId=<工作区 id>（跨区同样会弹确认框）。`;
}

/**
 * resident-list / resident-get / resident-retire / resident-resume / resident-remove.
 * Query actions take no writes; retire/resume/remove route through lifecycle's own
 * human-confirmed management methods (remove drops the lifecycle record only and
 * keeps the session files).
 */
export async function runResidentLifecycleAction({ args, ctx, policy, lifecycle, confirm, exec, workspaceRegistry, ask } = {}) {
	const action = typeof args?.action === "string" ? args.action : "";
	const extraKeys = Object.keys(args ?? {}).filter((k) => k !== "action");
	const allowed = action === "resident-list" ? ["scope", "workspaceId", "team", "limit", "cursor"]
		: action === "resident-get" ? ["name", "sessionId", "scope", "workspaceId"]
			: ["name", "sessionId"];
	if (!allowed.includes("scope") && extraKeys.some((key) => !allowed.includes(key))) return fail("invalid-args", `action=${action} 不接受字段 ${extraKeys.filter((k) => !allowed.includes(k)).join("、")}。`);
	if (lifecycle === undefined || lifecycle === null || typeof lifecycle.listResidents !== "function") return fail("unsupported", "宿主/插件未提供 lifecycle.listResidents（生命周期未启用）。");
	const view = (typeof policy?.get === "function" ? policy.get() : null) ?? { teams: [] };

	if (action === "resident-list") {
		const registry = workspaceRegistryOf(ctx, { workspaceRegistry });
		if (extraKeys.some((key) => !allowed.includes(key))) return fail("invalid-args", `action=resident-list 不接受字段 ${extraKeys.filter((k) => !allowed.includes(k)).join("、")}。`);
		const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
		if (scope !== "workspace" && scope !== "profile") return fail("invalid-args", "resident-list.scope 只支持 workspace（默认，当前工作区）或 profile（全部 profile，需确认）。");
		const paging = readResidentPaging(args);
		if (paging.error !== undefined) return { ok: false, error: paging.error };
		const allRaw = lifecycle.listResidents();
		const all = Array.isArray(allRaw) ? allRaw : [];
		const targetWorkspace = nonEmptyString(args.workspaceId) ? args.workspaceId.trim() : "";
		const teamFilter = nonEmptyString(args.team) ? args.team.trim() : "";
		const confirmFn = typeof ask === "function" ? ask : buildResidentConfirm(ctx, exec, confirm);
		const wsCtx = await callerWorkspaceContext({ ctx, policy, exec, registry });
		const currentIds = wsCtx.ids;
		const currentId = currentIds[0] ?? "";
		let list;
		if (scope === "profile") {
			const approved = await confirmFn({ action: "resident-list", scope: "profile", detail: `请求列出当前 profile 的全部 resident（共 ${all.length} 个）；请确认可见范围。` });
			if (approved !== true) return fail("confirmation-denied", "profile 范围 resident 列表需要人类明确确认；已取消，未返回任何 resident。若只是找团队成员，请用 team_agency_roster action=get（只读、不弹窗）。");
			list = targetWorkspace !== "" ? all.filter((record) => record?.workspaceId === targetWorkspace) : all;
		} else {
			if (targetWorkspace !== "") {
				const cross = !currentIds.includes(targetWorkspace);
				if (cross) {
					const approved = await confirmFn({ action: "resident-list", scope: "profile", workspaceId: targetWorkspace, detail: `请求查看工作区 ${targetWorkspace} 的 resident（当前工作区 ${currentIds.length === 0 ? "未知" : currentIds.join("/")}；共 ${all.length} 个 resident）；跨工作区查看需要确认可见范围。` });
					if (approved !== true) return fail("confirmation-denied", `跨工作区 resident 列表（workspaceId=${targetWorkspace}）需要人类明确确认；已取消，未返回任何 resident。若只是找团队成员，请用 team_agency_roster action=get（只读、不弹窗）；否则重试并在确认框选「确认」。`);
				}
				list = all.filter((record) => record?.workspaceId === targetWorkspace);
			} else {
				if (currentIds.length === 0) {
					if (wsCtx.ambiguous) return fail("workspace-unavailable", "当前会话 cwd 对应多个工作区且无法确定归属；默认不猜——请显式传 workspaceId 或 team（或用 scope=profile，会弹确认框）；团队/角色查询请用 team_agency_roster action=get。");
					return fail("workspace-unavailable", "无法从当前会话解析工作区；跨工作区请用 scope=profile（会弹确认框）或指定 workspaceId=<工作区 id>；团队/角色查询请用 team_agency_roster action=get。");
				}
				list = all.filter((record) => currentIds.includes(record?.workspaceId));
			}
		}
		const decorated = list.map((r) => decorateResident(r, view));
		const filtered = teamFilter === "" ? decorated : decorated.filter((r) => Array.isArray(r.bindings) && r.bindings.some((b) => b.team === teamFilter));
		const page = paginate(filtered, paging.value.limit, paging.value.cursor);
		const usedWorkspace = targetWorkspace !== "" ? targetWorkspace : (scope === "profile" ? "profile" : (currentIds.length === 0 ? currentId : currentIds.join("/")));
		const message = filtered.length === 0 ? hintNoResident(scope, usedWorkspace) : `scope=${scope}${targetWorkspace !== "" ? ` · workspaceId=${targetWorkspace}` : ""}${teamFilter !== "" ? ` · team=${teamFilter}` : ""}`;
		return { ok: true, kind: "residents", scope, ...page, message };
	}

	if (action === "resident-get") {
		if (extraKeys.some((key) => !allowed.includes(key))) return fail("invalid-args", `action=resident-get 不接受字段 ${extraKeys.filter((k) => !allowed.includes(k)).join("、")}。`);
		const hasName = nonEmptyString(args.name);
		const hasSid = nonEmptyString(args.sessionId);
		if (hasName === hasSid) return fail("invalid-args", "action=resident-get 必须且只能给 name 或 sessionId 之一。");
		const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
		if (scope !== "workspace" && scope !== "profile") return fail("invalid-args", "resident-get.scope 只支持 workspace（默认）或 profile（跨工作区需确认）。");
		const record = await resolveRecord(lifecycle, args);
		if (record === null || record === undefined) return fail("not-found", `未找到 resident ${args.name ?? args.sessionId}。若你要找的是团队成员/角色/现任 session id，请用 team_agency_roster action=get（只读、不弹窗）。`);
		const registry = workspaceRegistryOf(ctx, { workspaceRegistry });
		const targetWorkspace = nonEmptyString(args.workspaceId) ? args.workspaceId.trim() : "";
		const wsCtx = await callerWorkspaceContext({ ctx, policy, exec, registry });
		const currentIds = wsCtx.ids;
		const currentId = currentIds[0] ?? "";
		const confirmFn = typeof ask === "function" ? ask : buildResidentConfirm(ctx, exec, confirm);
		const recordWorkspace = record.workspaceId ?? "";
		// Wrong explicit workspaceId: answer "not found under that workspace" WITHOUT
		// revealing the resident's real workspace id/record, and without offering a
		// confirmation dialog that would leak it (B6 source ruling).
		if (targetWorkspace !== "" && recordWorkspace !== targetWorkspace) {
			return fail("not-found", `工作区 ${targetWorkspace} 下没有找到 resident ${args.name ?? args.sessionId}。若你要找的是团队成员/角色/现任 session id，请用 team_agency_roster action=get（只读、不弹窗）。`);
		}
		if (scope === "profile") {
			const approved = await confirmFn({ action: "resident-get", scope: "profile", name: args.name, sessionId: args.sessionId, detail: "请求读取该 resident 记录（可能位于其它工作区）；跨工作区查看需要确认可见范围。" });
			if (approved !== true) return fail("confirmation-denied", "跨工作区 resident get 需要人类明确确认；已取消。若只是找团队成员，请用 team_agency_roster action=get（只读、不弹窗）；否则重试并在确认框选「确认」。");
		} else if (targetWorkspace !== "") {
			const cross = !currentIds.includes(targetWorkspace);
			if (cross) {
				const approved = await confirmFn({ action: "resident-get", scope: "profile", workspaceId: targetWorkspace, name: args.name, sessionId: args.sessionId, detail: `请求读取工作区 ${targetWorkspace} 的 resident（当前工作区 ${currentIds.length === 0 ? "未知" : currentIds.join("/")}）；跨工作区查看需要确认可见范围。` });
				if (approved !== true) return fail("confirmation-denied", `跨工作区 resident get（workspaceId=${targetWorkspace}）需要人类明确确认；已取消。若只是找团队成员，请用 team_agency_roster action=get（只读、不弹窗）；否则重试并在确认框选「确认」。`);
			}
		} else {
			if (currentIds.length === 0) {
				if (wsCtx.ambiguous) return fail("workspace-unavailable", "当前会话 cwd 对应多个工作区且无法确定归属；默认不猜——请显式传 workspaceId 或 team（或用 scope=profile，会弹确认框）；团队/角色查询请用 team_agency_roster action=get。");
				return fail("workspace-unavailable", "无法从当前会话解析工作区；跨工作区请用 scope=profile（会弹确认框）或指定 workspaceId=<工作区 id>；团队/角色查询请用 team_agency_roster action=get。");
			}
			if (!currentIds.includes(recordWorkspace)) {
				// Never leak the resident's real workspace id before confirmation.
				return fail("scope-denied", `目标 resident ${args.name ?? args.sessionId} 不在当前工作区 ${currentIds.join("/")}。跨工作区查看请用 scope=profile（会弹确认框）或显式 workspaceId=<目标工作区 id>（跨区同样需确认）；若你找的是团队成员，请用 team_agency_roster action=get（只读、不弹窗）。`);
			}
		}
		return { ok: true, record: decorateResident(record, view) };
	}

	// resident-retire / resident-resume / resident-remove
	if (extraKeys.some((key) => !allowed.includes(key))) return fail("invalid-args", `action=${action} 不接受字段 ${extraKeys.filter((k) => !allowed.includes(k)).join("、")}。`);
	const hasName = nonEmptyString(args.name);
	const hasSid = nonEmptyString(args.sessionId);
	if (hasName === hasSid) return fail("invalid-args", `action=${action} 必须且只能给 name 或 sessionId 之一。`);
	const record = await resolveRecord(lifecycle, args);
	if (record === null || record === undefined) return fail("not-found", `未找到 resident ${args.name ?? args.sessionId}。`);
	const bindings = findResidentBindings(view, record.id);
	if ((action === "resident-retire" || action === "resident-remove") && bindings.length > 0) {
		const first = bindings[0];
		return fail("still-member", `resident ${record.name}（${record.id}）仍是团队 ${first.team} 的角色 ${first.role} 现任；请先由该队现任协调者用 team_agency_roster action=unassign team=${first.team} role=${first.role} name=${record.name} 解绑（或用 action=retire team=${first.team} role=${first.role} 退役该角色）后再 ${action}。${action === "resident-remove" ? "remove 只清生命周期登记，不删除会话/消息文件。" : ""}`);
	}
	const method = action === "resident-retire" ? "retireResident" : action === "resident-resume" ? "resumeResident" : "removeResident";
	if (typeof lifecycle[method] !== "function") return fail("unsupported", `lifecycle.${method} 不可用。`);
	const askFn = typeof ask === "function" ? ask : buildResidentConfirm(ctx, exec, confirm);
	const request = hasName ? { name: args.name.trim() } : { sessionId: args.sessionId.trim() };
	try {
		const result = await lifecycle[method](request, exec, askFn);
		const note = action === "resident-remove" ? "已移除生命周期登记：只清名册/生命周期记录，会话文件与消息保留、不删除；拒达墓碑保留。" : undefined;
		return { ok: true, record: decorateResident(result, view), ...(note ? { message: note } : {}) };
	} catch (error) {
		return { ok: false, error: normalizeError(error, "lifecycle-error") };
	}
}

// ---------------------------------------------------------------------------
// all-session query for roster (optional workspace/team filters)
// ---------------------------------------------------------------------------
export async function runSessionsQuery({ args, ctx, policy, exec, workspaceRegistry, confirm } = {}) {
	const allowed = ["workspaceId", "team", "scope", "limit", "cursor"];
	const extra = Object.keys(args ?? {}).filter((k) => k !== "action" && !allowed.includes(k));
	if (extra.length > 0) return fail("invalid-args", `action=sessions 不接受字段 ${extra.join("、")}。`);
	const paging = readResidentPaging(args);
	if (paging.error !== undefined) return { ok: false, error: paging.error };
	const scope = args.scope === undefined || args.scope === null || args.scope === "" ? "workspace" : args.scope;
	if (scope !== "workspace" && scope !== "profile") return fail("invalid-args", "sessions.scope 只支持 workspace（默认，当前工作区真实归属会话）或 profile（当前 profile，需确认）。");
	if (ctx?.sessionQuery === undefined || typeof ctx.sessionQuery.listSessions !== "function") return fail("unsupported", "宿主没有 sessionQuery.listSessions（无法列出会话）。");
	const view = (typeof policy?.get === "function" ? policy.get() : null) ?? { teams: [] };
	const registry = workspaceRegistryOf(ctx, { workspaceRegistry });
	const records = await ctx.sessionQuery.listSessions(undefined);
	const all = Array.isArray(records) ? records : [];
	const team = nonEmptyString(args.team) ? args.team.trim() : "";
	let teamRow = null;
	let teamSessions = null;
	if (team !== "") {
		teamRow = (view.teams ?? []).find((entry) => entry.name === team) ?? null;
		if (teamRow === null) return fail("team-not-found", `团队 ${team} 不在注册表中；全部团队/角色/现任用 team_agency_roster action=get 查询。`);
		teamSessions = new Set();
		for (const entry of teamRow.roles ?? []) if (typeof entry.current === "string" && entry.current !== "") teamSessions.add(entry.current);
	}
	const targetWorkspace = nonEmptyString(args.workspaceId) ? args.workspaceId.trim() : "";
	const selfId = exec?.agent?.id;
	const wsCtx = await callerWorkspaceContext({ ctx, policy, exec, registry });
	const currentIds = wsCtx.ids;
	const callerCwd = wsCtx.callerCwd;
	const list = wsCtx.list;
	const workspaceDirs = (ids) => (list ?? []).filter((ws) => ids.includes(workspaceIdOf(ws))).map((ws) => workspaceMainDirectoryOf(registry, ws)).filter((dir) => dir !== "");
	const teamDir = teamRow !== null && typeof teamRow.workspace === "string" ? teamRow.workspace.trim() : "";
	const teamWorkspaceIds = teamDir !== "" && list !== null
		? list.filter((ws) => workspaceMainDirectoryOf(registry, ws) === teamDir).map((ws) => workspaceIdOf(ws)).filter((id) => id !== "")
		: [];
	const confirmFn = buildResidentConfirm(ctx, exec, confirm);
	// scope=profile (the whole profile, or any cross-workspace view) is a confirmed
	// visibility boundary.
	if (scope === "profile") {
		const approved = await confirmFn({
			action: "sessions", scope: "profile", workspaceId: targetWorkspace || undefined,
			detail: `请求列出当前 profile 的会话${targetWorkspace !== "" ? `（限定 workspaceId=${targetWorkspace}）` : ""}${team !== "" ? `（限定 team=${team}）` : ""}：宿主记录 ${all.length} 条；工作区归属不明（无 registry 绑定且 cwd 对应多个 workspace）的会话会被排除，不归入任一工作区。请确认可见范围。`,
		});
		if (approved !== true) return fail("confirmation-denied", "profile 范围会话列表需要人类明确确认；已取消，未返回任何会话。默认 scope=workspace 只列当前工作区真实归属会话；若只是找团队成员请用 team_agency_roster action=get（只读、不弹窗）。");
	}
	if (scope === "workspace") {
		// Cross-workspace team access requires scope=profile+confirmation.
		if (team !== "" && teamWorkspaceIds.length > 0 && !teamWorkspaceIds.some((id) => currentIds.includes(id))) {
			return fail("scope-denied", `团队 ${team} 的工作区不是当前工作区 ${currentIds.length === 0 ? "（无法解析）" : currentIds.join("/")}；跨工作区查询需 scope=profile（会弹确认框）。默认 scope=workspace 只查当前工作区真实归属会话；若只是找团队成员请用 team_agency_roster action=get（只读、不弹窗）。`);
		}
		if (targetWorkspace !== "") {
			if (!currentIds.includes(targetWorkspace)) {
				if (currentIds.length === 0) return fail("workspace-unavailable", `无法从当前会话解析工作区，无法校验 workspaceId=${targetWorkspace} 是否属当前工作区；按工作区/跨工作区查询请用 scope=profile（会弹确认框），或去掉 workspaceId 只查当前工作区会话。`);
				return fail("scope-denied", `工作区 ${targetWorkspace} 不是当前工作区 ${currentIds.join("/")}；跨工作区查询需 scope=profile（会弹确认框）。默认 scope=workspace 只查当前工作区真实归属会话；若只是找团队成员请用 team_agency_roster action=get（只读、不弹窗）。`);
			}
		} else if (currentIds.length === 0) {
			if (wsCtx.ambiguous) return fail("workspace-unavailable", "当前会话 cwd 对应多个工作区且无法确定归属；默认不猜——请显式传 workspaceId 或 team（或用 scope=profile，会弹确认框）列出会话。");
			// Defensive: never let bound A/B sessions enter default results via a raw cwd
			// fallback when the cwd maps to more than one workspace id.
			if (list !== null && callerCwd !== "") {
				const cwdWorkspaceIds = list.filter((ws) => workspaceMainDirectoryOf(registry, ws) === callerCwd).map((ws) => workspaceIdOf(ws)).filter((id) => id !== "");
				if (cwdWorkspaceIds.length > 1) return fail("workspace-unavailable", "当前会话 cwd 对应多个工作区且无法确定归属；默认不猜——请显式传 workspaceId 或 team（或用 scope=profile，会弹确认框）列出会话。");
			}
			if (callerCwd === "") return fail("workspace-unavailable", "无法读取当前会话的 cwd，无法列出当前工作区会话；可用 scope=profile（会弹确认框）列出当前 profile 会话。");
		}
	}
	// Strict workspace filtering by REAL membership (registry.resolveBySession); cwd is
	// only the fallback for unbound sessions when the target workspaces' directories
	// are known. scope=profile without workspaceId/team covers the whole profile.
	let filterWorkspaceIds = [];
	let fallbackDirs = [];
	let useCwdFilter = false;
	if (targetWorkspace !== "") {
		if (list !== null && !list.some((ws) => workspaceIdOf(ws) === targetWorkspace)) {
			return fail("workspace-unavailable", `找不到工作区 ${targetWorkspace}；用 team_agency_roster action=workspaces 查看可用工作区 id。`);
		}
		if (list === null && (registry === undefined || registry === null || typeof registry.resolveBySession !== "function")) {
			return fail("unsupported", "宿主没有 workspaceRegistry.list 或 resolveBySession（无法按 workspaceId 过滤）。");
		}
		filterWorkspaceIds = [targetWorkspace];
		fallbackDirs = workspaceDirs([targetWorkspace]);
	} else if (scope === "workspace") {
		if (currentIds.length > 0) {
			filterWorkspaceIds = currentIds.slice();
			fallbackDirs = workspaceDirs(currentIds);
		} else {
			useCwdFilter = true;
		}
	} else if (teamWorkspaceIds.length > 0) {
		// scope=profile + team filter across workspaces: restrict to the team's real workspace membership.
		filterWorkspaceIds = teamWorkspaceIds.slice();
		fallbackDirs = workspaceDirs(teamWorkspaceIds);
	}
	const filtered = [];
	for (const record of all) {
		const id = record?.header?.id;
		if (typeof id !== "string" || id === "") continue;
		if (teamSessions !== null && !teamSessions.has(id)) continue;
		const cwd = record?.header?.cwd;
		let memberWorkspaceId = "";
		if (registry !== undefined && registry !== null && typeof registry.resolveBySession === "function") {
			try { memberWorkspaceId = workspaceIdOf(await registry.resolveBySession(id)); } catch { memberWorkspaceId = ""; }
		}
		// Unbound session whose cwd is shared by several workspaces: there is no safe
		// workspace attribution. Exclude it from every sessions view (default A,
		// confirmed B, and profile without a workspace filter) rather than counting
		// it in two workspaces ("目标 cwd 歧义也不要归入两区" — source ruling).
		let cwdWorkspaceIds = null;
		if (memberWorkspaceId === "" && list !== null && cwd !== undefined) {
			cwdWorkspaceIds = list.filter((ws) => workspaceMainDirectoryOf(registry, ws) === cwd).map((ws) => workspaceIdOf(ws)).filter((wid) => wid !== "");
			if (cwdWorkspaceIds.length > 1) continue;
		}
		if (filterWorkspaceIds.length > 0) {
			// Workspace membership is authoritative from the registry (two workspaces may
			// share one cwd). Only a session with no registry binding falls back to cwd.
			if (memberWorkspaceId !== "") {
				if (!filterWorkspaceIds.includes(memberWorkspaceId)) continue;
			} else if (list !== null) {
				if (cwdWorkspaceIds === null || cwdWorkspaceIds.length !== 1 || !filterWorkspaceIds.includes(cwdWorkspaceIds[0])) continue;
			} else if (fallbackDirs.length > 0) {
				if (!fallbackDirs.includes(cwd)) continue;
			} else {
				continue;
			}
		} else if (useCwdFilter) {
			if (cwd !== callerCwd) continue;
		}
		const allBindings = findResidentBindings(view, id);
		// A session may hold roles in several teams: when filtering by team, report the
		// binding for THAT team; without a team filter, keep all bindings visible.
		const binding = teamSessions !== null
			? (allBindings.find((entry) => entry.team === team) ?? null)
			: (allBindings[0] ?? null);
		const displayBindings = teamSessions !== null ? (binding === null ? [] : [binding]) : allBindings;
		const agent = ctx.agents?.get?.(id);
		filtered.push({
			id,
			title: record?.header?.title ?? "",
			cwd: record?.header?.cwd ?? "",
			live: agent !== undefined,
			running: agent?.status === "running",
			self: selfId !== undefined && id === selfId,
			team: binding?.team ?? null,
			role: binding?.role ?? null,
			bindings: displayBindings,
		});
	}
	const page = paginate(filtered, paging.value.limit, paging.value.cursor);
	// Deliberately no `items` key here: the formatter's resident/workspace branch
	// keys on `items`, and an extra `items` made sessions print as resident rows.
	return {
		ok: true,
		kind: "sessions",
		scope,
		sessions: page.items,
		total: filtered.length,
		nextCursor: page.nextCursor,
	};
}
