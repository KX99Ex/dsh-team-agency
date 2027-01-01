// F6 recover lifecycle shell (t-84): revive-batch / auto / gc entry, validation,
// human confirmation, and error codes. The lifecycle core is injected; no import
// of ./lifecycle.js here so the shell is unit-testable with a stub.

import { describeError, wellFormed, askDialog, isDeadMemberCandidate, memberIsLive } from "./shared.js";

export const RECOVER_SHELL_ACTIONS = ["revive-batch", "auto", "gc"];
export const AUTO_MODES = ["query", "enable", "disable"];
export const GC_SCOPES = ["expired", "consents", "forensics", "lifecycle"];
export const RECOVER_CONFIRM_TIMEOUT_MS = 180000;
export { MEMBER_LIVE_ACTUALS } from "./shared.js";

function fail(code, message) { return { ok: false, error: { code, message } }; }
function normalizeError(error, fallbackCode) {
	const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : fallbackCode;
	const message = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : describeError(error);
	return { code, message };
}
function roleCurrent(team, roleName) {
	const role = Array.isArray(team?.roles) ? team.roles.find((entry) => entry.role === roleName) : undefined;
	return role === undefined || role.current === null || role.current === undefined ? null : role.current;
}
function isCurrentMember(team, sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return false;
	return Array.isArray(team?.roles) && team.roles.some((entry) => entry.current === sessionId);
}

function describePreview(preview) {
	if (preview === null || typeof preview !== "object") return String(preview ?? "");
	const lines = ["请确认本次操作："];
	const add = (label, value) => { if (value !== undefined && value !== null && value !== "") lines.push(`${label}：${value}`); };
	add("action", preview.action);
	add("team", preview.team); add("role", preview.role); add("sessionId", preview.sessionId ?? preview.id);
	add("mode", preview.mode); add("scope", preview.scope); add("expectedRevision", preview.expectedRevision);
	add("detail", preview.detail);
	if (Array.isArray(preview.candidates)) {
		lines.push(`候选（${preview.candidates.length} 项）：`);
		for (const item of preview.candidates) lines.push(`- ${item.team ?? preview.team}/${item.role ?? "?"} · ${item.id ?? item.sessionId ?? "?"} · actual=${item.actual ?? "?"} · desired=${item.desired ?? "?"}`);
	}
	if (Array.isArray(preview.members)) {
		lines.push(`成员（${preview.members.length} 项）：`);
		for (const item of preview.members) lines.push(`- ${item.team ?? preview.team}/${item.role ?? "?"} · ${item.id ?? item.sessionId ?? "?"} · auto=${item.autoRevive ?? "?"}`);
	}
	return lines.join("\n");
}

export function buildRecoverConfirm(ctx, exec, overrideConfirm = undefined) {
	return async (preview) => {
		if (typeof overrideConfirm === "function") return (await overrideConfirm(preview)) === true;
		const userQuestions = ctx?.get?.("userQuestions");
		if (userQuestions === undefined || userQuestions === null || typeof userQuestions.ask !== "function") return false;
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, RECOVER_CONFIRM_TIMEOUT_MS);
		timer.unref?.();
		const forward = () => controller.abort();
		exec?.signal?.addEventListener?.("abort", forward);
		try {
			const shortTitle = `确认恢复操作：${preview?.action ?? "?"}${preview?.team ? ` ${preview.team}` : ""}${preview?.scope ? ` ${preview.scope}` : ""}？`;
			const answer = await askDialog(userQuestions, {
				questions: [{
					id: "team-recover-shell",
					header: "团队恢复确认",
					question: wellFormed(shortTitle),
					detail: wellFormed(`${describePreview(preview)}\n\n只有明确选择「确认」才继续；取消/超时/无确认服务均不执行。`),
					options: [
						{ label: "确认", description: "按以上内容执行本次恢复操作" },
						{ label: "取消", description: "不执行，零写入" },
					],
				}],
				agent: exec?.agent,
				signal: controller.signal,
			});
			const item = Array.isArray(answer?.answers) ? answer.answers.find((entry) => entry?.id === "team-recover-shell") : undefined;
			return Array.isArray(item?.selected) && item.selected[0] === "确认";
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			exec?.signal?.removeEventListener?.("abort", forward);
		}
	};
}

function parseRoles(value) {
	if (value === undefined || value === null || value === "") return undefined;
	const list = Array.isArray(value) ? value : (typeof value === "string" ? value.split(",") : null);
	if (list === null) return { error: fail("invalid-args", "roles 必须是字符串数组或逗号分隔的角色名。") };
	const roles = list.map((entry) => typeof entry === "string" ? entry.trim() : "").filter((entry) => entry !== "");
	if (roles.length !== list.length || roles.length === 0) return { error: fail("invalid-args", "roles 必须全部是非空角色名，且至少一项。") };
	return { value: [...new Set(roles)] };
}

function memberIdOf(record) { return record?.id ?? record?.sessionId; }
export function isDeadCandidate(record) {
	return isDeadMemberCandidate(record);
}

/**
 * Execute a recover lifecycle action with injected lifecycle + confirm.
 * @returns {Promise<{ok:true,...}|{ok:false,error:{code,message}}>}
 */
export async function runRecoverShellAction({ action, args, ctx, policy, lifecycle, confirm, exec } = {}) {
	if (!RECOVER_SHELL_ACTIONS.includes(action)) return fail("invalid-action", `action 必须是闭集 ${RECOVER_SHELL_ACTIONS.join(" / ")} 之一。`);
	const teamName = typeof args?.team === "string" ? args.team.trim() : "";
	if (!/^[a-z0-9-]+$/u.test(teamName)) return fail("invalid-args", "team 必填（[a-z0-9-]+）。");
	const team = (policy?.get?.().teams ?? []).find((entry) => entry.name === teamName) ?? null;
	if (team === null) return fail("team-not-found", `团队 ${teamName} 不在注册表中。`);
	const caller = exec?.agent?.id;
	const ask = buildRecoverConfirm(ctx, exec, confirm);
	const member = isCurrentMember(team, caller);

	if (action === "revive-batch") {
		if (lifecycle === undefined || lifecycle === null || typeof lifecycle.listMembers !== "function") return fail("unsupported", "lifecycle.listMembers 不可用（生命周期未启用）。");
		const roles = parseRoles(args?.roles);
		if (roles?.error !== undefined) return roles.error;
		const mode = args?.mode === undefined || args?.mode === null || args?.mode === "" ? "resume" : args.mode;
		if (mode !== "resume" && mode !== "auto") return fail("invalid-args", "revive-batch.mode 只支持 resume（默认，仅此次恢复）或 auto（为选中项启用启动恢复）。");
		const recordsRaw = await lifecycle.listMembers(teamName);
		const records = Array.isArray(recordsRaw) ? recordsRaw : [];
		const currentRecords = records.filter((record) => {
			if (record === null || typeof record !== "object") return false;
			const recordRole = record.role ?? "";
			return roleCurrent(team, recordRole) === memberIdOf(record); // only current holder, not former/temporary
		});
		const deadCurrent = currentRecords.filter((record) => isDeadCandidate(record));
		const candidates = deadCurrent.filter((record) => roles?.value === undefined || roles.value.includes(record.role ?? ""));
		const filteredOutByRoles = deadCurrent.length - candidates.length;
		const counts = {
			lifecycleMembers: records.length,
			currentHolders: currentRecords.length,
			liveCurrent: currentRecords.filter((record) => memberIsLive(record)).length,
			deadCurrent: deadCurrent.length,
			filteredOutByRoles,
			candidates: candidates.length,
		};
		counts.otherCurrent = Math.max(0, counts.currentHolders - counts.liveCurrent - counts.deadCurrent);
		if (!member) return { ok: true, readOnly: true, candidates, reason: "调用方不是该队现任成员：仅返回只读候选，不发起恢复。" };
		if (candidates.length === 0) {
			const roleNote = roles?.value === undefined ? "" : `；roles=${roles.value.join(",")} 过滤掉 ${filteredOutByRoles} 个 dead 现任`;
			return {
				ok: true, readOnly: false, candidates: [], results: [], counts,
				message: `没有符合条件的 dead 现任成员。计数：团队 ${teamName} 生命周期成员 ${counts.lifecycleMembers} 条 / 当前角色现任 ${counts.currentHolders} 人（其中已活 ${counts.liveCurrent} 人、dead 现任 ${counts.deadCurrent} 人${roleNote}、其它非活非 dead 状态 ${counts.otherCurrent} 人、最终候选 ${counts.candidates} 人）。只有 desired=active 且 actual 为 offline/retrying/blocked 的现任才入选；live-external 视为活，deleted/retired 不入选。`,
			};
		}
		const preview = {
			action: "revive-batch", team: teamName, mode,
			detail: mode === "auto" ? "为选中的 dead 现任成员逐项启用启动自动恢复" : "仅此次逐个恢复选中的 dead 现任成员（不启用启动自动恢复）",
			candidates: candidates.map((record) => ({ team: teamName, role: record.role, id: memberIdOf(record), desired: record.desired, actual: record.actual })),
		};
		const approved = await ask(preview);
		if (approved !== true) return fail("confirmation-denied", "恢复批次需要人类明确确认；已取消，零恢复。");
		const results = [];
		for (const record of candidates) {
			const role = record.role;
			const sessionId = memberIdOf(record);
			try {
				const result = mode === "auto"
					? await lifecycle.setMemberAuto({ team: teamName, role, sessionId, enabled: true }, exec, async () => true)
					: await lifecycle.resumeMember({ team: teamName, role, sessionId }, exec, async () => true);
				results.push({ team: teamName, role, sessionId, ok: true, result });
			} catch (error) {
				results.push({ team: teamName, role, sessionId, ok: false, error: normalizeError(error, "lifecycle-error") });
			}
		}
		return { ok: true, readOnly: false, mode, candidates: preview.candidates, results, partial: results.some((entry) => entry.ok !== true) };
	}

	if (action === "auto") {
		if (lifecycle === undefined || lifecycle === null || typeof lifecycle.listMembers !== "function") return fail("unsupported", "lifecycle.listMembers 不可用（生命周期未启用）。");
		const mode = args?.mode === undefined || args?.mode === null || args?.mode === "" ? "query" : args.mode;
		if (!AUTO_MODES.includes(mode)) return fail("invalid-args", "auto.mode 只支持 query（默认）/ enable / disable。");
		const role = typeof args?.role === "string" ? args.role.trim() : "";
		const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
		const recordsRaw = await lifecycle.listMembers(teamName);
		const records = Array.isArray(recordsRaw) ? recordsRaw : [];
		const filtered = records.filter((record) => record?.team === undefined || record.team === teamName)
			.filter((record) => role === "" || record?.role === role)
			.filter((record) => sessionId === "" || memberIdOf(record) === sessionId);
		if (mode === "query") return { ok: true, mode: "query", members: filtered.map((record) => ({ ...record, team: teamName })) };
		if (role === "" || sessionId === "") return fail("invalid-args", "auto enable/disable 必须精确给 role 与 sessionId。");
		if (!member) return fail("permission-denied", "只有该队现任成员可以请求启用/撤销某成员的启动自动恢复。");
		if (typeof lifecycle.setMemberAuto !== "function") return fail("unsupported", "lifecycle.setMemberAuto 不可用。");
		const result = await lifecycle.setMemberAuto({ team: teamName, role, sessionId, enabled: mode === "enable" }, exec, ask);
		return { ok: true, mode, result };
	}

	// gc: preview + confirmation + apply with expectedRevision.
	const scope = typeof args?.scope === "string" ? args.scope.trim() : "";
	if (!GC_SCOPES.includes(scope)) return fail("invalid-args", `gc.scope 必须是闭集 ${GC_SCOPES.join(" / ")} 之一。`);
	const expectedRevision = args?.expectedRevision;
	if ((typeof expectedRevision !== "string" || expectedRevision.trim() === "") && typeof expectedRevision !== "number") return fail("invalid-args", "gc 必须给 expectedRevision（预览时的修订号），防预览过期。");
	if (lifecycle === undefined || lifecycle === null || typeof lifecycle.gcPreview !== "function" || (typeof lifecycle.gcApply !== "function" && typeof lifecycle.gc !== "function")) {
		return fail("unsupported", "lifecycle.gcPreview / gcApply 不可用（GC 外壳尚未接线）。");
	}
	const previewRaw = await lifecycle.gcPreview({ scope });
	const preview = {
		action: "gc", team: teamName, scope, expectedRevision,
		detail: previewRaw?.summary ?? previewRaw?.detail ?? `清理范围 ${scope}（受上限与人工确认约束）`,
		candidates: Array.isArray(previewRaw?.candidates) ? previewRaw.candidates : (Array.isArray(previewRaw?.items) ? previewRaw.items : undefined),
	};
	const approved = await ask(preview);
	if (approved !== true) return fail("confirmation-denied", "GC 需要人类明确确认；已取消，零清理。");
	const apply = typeof lifecycle.gcApply === "function" ? lifecycle.gcApply : lifecycle.gc;
	const result = await apply.call(lifecycle, { scope, expectedRevision, preview: previewRaw });
	return { ok: true, scope, expectedRevision, result };
}

export function formatRecoverShellResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) return `恢复操作失败 [${result.error?.code ?? "error"}]：${result.error?.message ?? "未知错误"}`;
	if (result.readOnly === true) {
		const lines = [`只读候选（${result.candidates?.length ?? 0} 项）：${result.reason ?? ""}`];
		for (const item of result.candidates ?? []) lines.push(`- ${item.team}/${item.role} · ${item.id} · actual=${item.actual ?? "?"}`);
		return lines.join("\n");
	}
	if (Array.isArray(result.members)) {
		const lines = [`auto 查询：${result.members.length} 项`];
		for (const item of result.members) lines.push(`- ${item.team}/${item.role} · ${item.id ?? item.sessionId} · actual=${item.actual ?? "?"} · auto=${item.autoRevive ?? "?"}`);
		return lines.join("\n");
	}
	if (Array.isArray(result.results)) {
		const lines = [`${result.mode ?? "resume"} 批次：${result.results.length} 项${result.partial ? "（部分失败）" : ""}`];
		if (result.results.length === 0 && typeof result.message === "string" && result.message !== "") lines.push(result.message);
		for (const item of result.results) lines.push(`- ${item.team}/${item.role} · ${item.sessionId} → ${item.ok ? "已处理" : `失败 [${item.error?.code ?? "error"}] ${item.error?.message ?? ""}`}`);
		return lines.join("\n");
	}
	return "恢复操作完成。";
}
