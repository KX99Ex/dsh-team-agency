// t-171 (0.10.1): team_agency_summon is recruitment only — `create` is the ONE
// action (it is the only operation that mints a new session; the platform has no
// "delete session" primitive). Query / lifecycle / assign-unassign / workspace
// discovery all live on team_agency_roster now. This module keeps the strict
// argument validation, the human confirmation bridge, and the create call into
// the injected lifecycle core (`createResident`), plus the optional controlled
// roster bind when `team`/`role` are given.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { describeError, wellFormed, askDialog } from "./shared.js";
import { residentSummary } from "./resident-tools.js";
import { checkBindPreconditions, commitBindResident, coordinatorOnlyGate } from "./resident-team.js";

export const SUMMON_ACTIONS = ["create"];
export const SUMMON_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/u;
export const SUMMON_TEAM_RE = /^[a-z0-9-]{1,64}$/u;
export const SUMMON_ROLE_RE = /^[A-Za-z0-9_.:-]{1,64}$/u;
export const SUMMON_CONFIRM_TIMEOUT_MS = 180000;

function fail(code, message) { return { ok: false, error: { code, message } }; }
function normalizeError(error, fallbackCode) {
	const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : fallbackCode;
	const message = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : describeError(error);
	return { code, message };
}
function nonEmptyString(value) { return typeof value === "string" && value.trim() !== ""; }

/** Strict argument validation for team_agency_summon (create only). */
export function validateSummonArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: fail("invalid-args", "summon 参数必须是对象。").error };
	const action = typeof args.action === "string" ? args.action : "";
	if (!SUMMON_ACTIONS.includes(action)) {
		return { error: fail("invalid-action", `action 必须是闭集 ${SUMMON_ACTIONS.join(" / ")} 之一。team_agency_summon 是招人工具（新建 resident 会话），只有 create；查询/管理 resident、工作区与会话请用 team_agency_roster（action=resident-list|resident-get|resident-retire|resident-resume|resident-remove|assign|unassign|workspaces|sessions）。`).error };
	}
	const keys = Object.keys(args).filter((key) => key !== "action");
	const allowed = ["name", "workspaceId", "preset", "provider", "model", "team", "role"];
	const forbidden = keys.filter((key) => !allowed.includes(key));
	if (forbidden.length > 0) {
		const hint = forbidden.some((key) => ["cwd", "path", "sessionId", "permission", "autoApprove", "initialMessage", "roles"].includes(key))
			? "create 不接受 cwd / path / sessionId / permission / autoApprove / 初始指令 / roles；只接受现有 workspaceId（可先经 team_agency_roster action=workspaces 查询）以及可选 team/role。"
			: `action=create 不接受字段 ${forbidden.join("、")}。`;
		return { error: fail("invalid-args", hint).error };
	}
	if (!nonEmptyString(args.name) || !SUMMON_NAME_RE.test(args.name.trim())) return { error: fail("invalid-args", "create 需要合法 name：[a-z][a-z0-9-]{0,31}。").error };
	if (!nonEmptyString(args.workspaceId)) return { error: fail("workspace-required", "create 必须给现有 workspaceId（不接受 cwd/path，也不创建新工作区；可先经 team_agency_roster action=workspaces 查询）。").error };
	if (args.preset !== undefined && args.preset !== null && !nonEmptyString(args.preset)) return { error: fail("invalid-args", "preset 必须是非空字符串。").error };
	const hasProvider = args.provider !== undefined && args.provider !== null && args.provider !== "";
	const hasModel = args.model !== undefined && args.model !== null && args.model !== "";
	if (hasProvider !== hasModel) return { error: fail("invalid-args", "provider 与 model 必须同时给（完整 provider+model），不能只给一个。").error };
	if (hasProvider && (!nonEmptyString(args.provider) || !nonEmptyString(args.model))) return { error: fail("invalid-args", "provider 与 model 必须是非空字符串。").error };
	const hasTeam = args.team !== undefined && args.team !== null && args.team !== "";
	const hasRole = args.role !== undefined && args.role !== null && args.role !== "";
	if (hasRole && !hasTeam) return { error: fail("invalid-args", "role 只能与 team 一起给（不指定 team = 无队；指定 team 时 role 默认等于 name）。").error };
	if (hasTeam && (!nonEmptyString(args.team) || !SUMMON_TEAM_RE.test(args.team.trim()))) return { error: fail("invalid-args", "team 必须是团队名 [a-z0-9-]+（须已存在）。").error };
	if (hasRole && (!nonEmptyString(args.role) || !SUMMON_ROLE_RE.test(args.role.trim()))) return { error: fail("invalid-args", "role 必须是非空角色名（允许字母/数字/_ . : -）。").error };
	const name = args.name.trim();
	const team = hasTeam ? args.team.trim() : undefined;
	const role = hasTeam ? (hasRole ? args.role.trim() : name) : undefined;
	return {
		value: {
			action, name, workspaceId: args.workspaceId.trim(),
			...(args.preset ? { preset: args.preset.trim() } : {}),
			...(hasProvider ? { provider: args.provider.trim(), model: args.model.trim() } : {}),
			...(team ? { team, role } : {}),
		},
	};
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

/**
 * Execute team_agency_summon: create a resident session; optionally bind it to an
 * existing team role via the controlled roster path. `roster` extras:
 * `{ writerGate, writeRosterMirror, sections }` (injected by the host entry).
 * When the roster write fails after the session was created, the resident is
 * retired+removed (rollback); if rollback also fails the error says explicitly
 * that the resident exists but is NOT seated, with next-step actions.
 */
export async function runSummonAction({ args, ctx, policy, lifecycle, confirm, exec, roster = {} } = {}) {
	const validated = validateSummonArgs(args);
	if (validated.error !== undefined) return { ok: false, error: validated.error };
	const input = validated.value;
	const ask = buildSummonConfirm(ctx, exec, confirm);
	try {
		if (lifecycle === undefined || lifecycle === null || typeof lifecycle.createResident !== "function") return fail("unsupported", "宿主/插件未提供 lifecycle.createResident（生命周期未启用）。");
		const view = typeof policy?.get === "function" ? policy.get() : null;
		const caller = exec?.agent?.id;
		const allResidentsBefore = lifecycle && typeof lifecycle.listResidents === "function"
			? (Array.isArray(lifecycle.listResidents()) ? lifecycle.listResidents() : [])
			: [];
		const anyExisting = allResidentsBefore.find((entry) => entry?.name === input.name) ?? null;
		const existingBefore = anyExisting !== null && anyExisting.desired === "active" ? anyExisting : null;
		let expectedCreatedAt;
		if (input.team !== undefined) {
			if (typeof roster.writeRosterMirror !== "function") return fail("unsupported", "名册写面未注入（team_agency_summon create 不能直接入队）；请改用 team_agency_roster action=assign 由该队现任协调者入队。");
			if (view === null) return fail("unsupported", "policy 不可读：无法校验团队/角色。");
			if (anyExisting !== null && existingBefore === null) {
				return fail("name-reserved", `同名 resident ${input.name} 已存在但 desired=${anyExisting.desired ?? "?"}（非 active）；create 不能复用/新建该名字。请先用 team_agency_roster action=resident-resume name=${input.name} 恢复为 active，或 action=resident-remove 清理后再 create；入队已有 active resident 用 action=assign。`);
			}
			// Source ruling: summon create(team) entry is coordinator-only — never
			// bypassed by policy.writer=any.
			// Reused (idempotent) existing residents are pre-checked by THEIR id so a
			// binding elsewhere is refused before any write and a same-seat retry is
			// idempotent success (never role-occupied, never rolled back).
			const pre = checkBindPreconditions({ view, teamName: input.team, roleName: input.role, targetId: existingBefore?.id ?? null, caller, writerGate: coordinatorOnlyGate, residentOnly: true });
			if (pre.ok !== true) return fail(pre.code, pre.message);
			expectedCreatedAt = pre.team?.createdAt;
			if (pre.already === true) {
				return {
					ok: true, idempotent: true,
					record: { ...existingBefore, team: input.team, role: input.role },
					message: `已是该角色现任：团队 ${input.team} 的角色 ${input.role} 现任就是 resident ${input.name}（${existingBefore.id}）；create(team) 幂等返回：未新建、未写入名册、未回滚。`,
				};
			}
		}
		const payload = { name: input.name, workspaceId: input.workspaceId, ...(input.preset ? { preset: input.preset } : {}), ...(input.provider ? { provider: input.provider, model: input.model } : {}) };
		const options = input.team !== undefined ? { team: input.team, role: input.role } : undefined;
		const record = typeof lifecycle.createResident === "function"
			? await lifecycle.createResident(payload, exec, ask, options)
			: null;
		if (input.team === undefined) {
			return { ok: true, record: { ...record, team: null, role: null } };
		}
		// Only a resident created by THIS call may be rolled back. lifecycle.createResident
		// is idempotent for the same name/createdBy/binding and returns the EXISTING
		// resident; rolling that one back would retire/remove a pre-existing resident
		// (and bypass the roster's still-member guard).
		const reused = existingBefore !== null && existingBefore.id === record.id;
		const now = Date.now();
		const note = `summon create 入队（受控名册路径）：team=${input.team} role=${input.role}（resident 记忆/身份仍独立；未迁移 pairs/信任）`;
		const committed = await commitBindResident({
			policy, teamName: input.team, role: input.role, sessionId: record.id, note, now,
			writeRosterMirror: roster.writeRosterMirror, sections: roster.sections, residentOnly: true,
			writerGate: coordinatorOnlyGate, caller, expectedCreatedAt,
		});
		if (committed.ok !== true) {
			if (reused) {
				return fail("roster-write-failed", `既有 resident ${record.name}（${record.id}）未入队：名册写入失败（${committed.code}：${committed.message}）；本次未回滚/未注销既有 resident（仅本次新建的 resident 才回滚），原 resident 与既有绑定保持不变。请确认团队/角色/coordinator 状态后重试，或由该队现任 coordinator 用 team_agency_roster action=assign 入队。`);
			}
			// Roll back the newly created resident so no half-created, unseated resident remains.
			let cleaned = false;
			let cleanupError = "";
			try {
				if (typeof lifecycle.retireResident === "function") await lifecycle.retireResident({ name: record.name }, exec, async () => true);
				if (typeof lifecycle.removeResident === "function") await lifecycle.removeResident({ name: record.name }, exec, async () => true);
				cleaned = true;
			} catch (error) {
				cleanupError = describeError(error);
			}
			if (cleaned) {
				return fail("roster-write-failed", `resident ${record.name} 已创建但名册写入失败（${committed.code}：${committed.message}）；已回滚清理（retire+remove），不留半成品。请确认团队/角色状态后重试，或先建无队 resident 再用 team_agency_roster action=assign 入队。`);
			}
			return fail("roster-write-failed", `resident ${record.name}（${record.id}）已建但未入队：名册写入失败（${committed.code}：${committed.message}），回滚亦失败（${cleanupError}）。下一步：由该队现任协调者用 team_agency_roster action=assign name=${record.name} team=${input.team} role=${input.role} 入队，或用 team_agency_roster action=resident-retire/resident-remove 清理。`);
		}
		return {
			ok: true,
			record: { ...record, team: input.team, role: input.role },
			reused,
			...(reused ? { message: `复用既有 resident ${record.name}（createResident 幂等，未新建）；已写入团队 ${input.team} 的角色 ${input.role}。` } : {}),
			roster: { team: input.team, role: input.role, previous: committed.previous, clearedPending: committed.clearedPending, mirror: committed.mirror },
		};
	} catch (error) {
		return { ok: false, error: normalizeError(error, "lifecycle-error") };
	}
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
	if (result.record !== undefined) {
		return `summon 成功：${residentSummary(result.record)}${result.roster ? `\n已入队：团队 ${result.roster.team} · 角色 ${result.roster.role}（受控名册路径；未迁移 pairs/信任）` : ""}${typeof result.message === "string" && result.message !== "" ? `\n${result.message}` : ""}`;
	}
	return "summon 完成。";
}

export const SUMMON_TOOL_DESCRIPTION = "招人（新建 resident 会话）专用：team_agency_summon 只有 action=create，用于新建一个独立常驻 resident 会话（现有 workspaceId + name，可选 preset 或完整 provider+model；可选 team/role 直接入队，不指定 team = 无队）。create 需人类确认；指定 team 时必须已存在团队且调用者是该队现任 coordinator（**强制仅现任 coordinator，policy.writer=any 也不绕过**）、role 空缺（role 默认=name）；resident 仍保持独立记忆/身份，入队不迁移 pairs/信任；确认期间/写前事务内复核团队仍存在、caller 仍为现任 coordinator、role 仍空缺（不符则拒绝并回滚清理新 resident）；若名册写入失败会回滚清理，或明确报「已建但未入队」。找团队成员/角色/现任请用 team_agency_roster action=get；查/管 resident、工作区、会话、assign/unassign 都在 team_agency_roster（本工具没有 list/get/retire/resume/remove/assign/unassign/workspaces）。create 成功后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。";

export const SUMMON_TOOL_PARAMETERS = {
	action: { type: "string", required: true, enum: SUMMON_ACTIONS, description: "create（唯一动作）：新建 resident 会话并可选入队" },
	name: { type: "string", description: "resident 名（必填，[a-z][a-z0-9-]{0,31}）；指定 team 且未给 role 时 role 默认等于 name" },
	workspaceId: { type: "string", description: "create 必填：现有工作区 id（用 team_agency_roster action=workspaces 查询；不接受路径）" },
	preset: { type: "string", description: "可选：preset id" },
	provider: { type: "string", description: "可选：与 model 同时给" },
	model: { type: "string", description: "可选：与 provider 同时给" },
	team: { type: "string", description: "可选：已存在团队名；同时给出时把新建 resident 写入该队 roster（调用者须为该队现任 coordinator；role 须空缺）。不指定 team = 无队" },
	role: { type: "string", description: "可选：与 team 一起给；默认等于 name" },
};

export function createSummonToolDefinition({ ctx, policy, lifecycle, confirm, roster } = {}) {
	return defineTool({
		name: "team_agency_summon",
		description: SUMMON_TOOL_DESCRIPTION,
		parameters: SUMMON_TOOL_PARAMETERS,
		output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: wellFormed(String(value)) }] },
		timeoutMs: 60000,
		async execute(args, exec) {
			const result = await runSummonAction({ args, ctx, policy, lifecycle, confirm, roster, exec });
			const text = formatSummonResult(result);
			return wellFormed(text);
		},
	});
}

/** Register the tool on a tools service (called from index once lifecycle is wired). */
export function registerSummonTool(ctx, extras = {}) {
	return ctx.effect(() => ctx.tools.register(createSummonToolDefinition({ ctx, ...extras })), "team-agency: summon tool");
}
