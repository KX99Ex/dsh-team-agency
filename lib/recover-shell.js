// F6 recover lifecycle shell (t-84): revive-batch / auto / gc entry, validation,
// human confirmation, and error codes. The lifecycle core is injected; no import
// of ./lifecycle.js here so the shell is unit-testable with a stub.

import { describeError, wellFormed, askDialog, isDeadMemberCandidate, memberIsLive } from "./shared.js";
import { revision } from "./state-io.js";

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
// t-176: a provisional incumbent is NOT a formal member/operator. Mirrors the
// lifecycle seat(row, operator) rule: operator must be current in a role that is
// not provisional. A session that also holds another formal current role stays
// eligible (any formal current seat is enough).
function isCurrentMember(team, sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return false;
	return Array.isArray(team?.roles) && team.roles.some((entry) => entry.current === sessionId && !entry.provisional);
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

// t-175 (F1): mirror lifecycle.js seat(row) for a candidate's stored seat.
//   - resident without a stored team (missing/empty) is seat-free and recoverable;
//   - a non-empty stored team (resident or lifecycle member row) must still be the
//     current valid roster seat: same team (roster team), same role (roster role),
//     slot.current===id, mode==='sessions', no provisional slot, no pending role,
//     and (when the record carries one) the incarnation must match;
//   - lifecycle member rows always need a matching stored team/role;
//   - if policy cannot prove the stored seat is still valid, treat it as stale
//     (not recoverable) — never call resume with a seat that lifecycle would reject.
function storedSeatRecoverable({ kind, holderRole, id, record, team, teamName }) {
	if (record === null || typeof record !== "object") return false;
	const storedTeam = record.team;
	const seatFree = storedTeam === undefined || storedTeam === null || storedTeam === "";
	if (kind === "resident" && seatFree) return true;
	if (kind !== "resident" && seatFree) return false;
	if (storedTeam !== teamName) return false;
	if (record.role !== holderRole) return false;
	const slots = Array.isArray(team?.roles) ? team.roles : [];
	const slot = slots.find((entry) => entry.role === record.role);
	if (slot === undefined || slot.current !== id) return false;
	// normalizePolicy defaults mode to "sessions"; raw unit-test teams may omit it.
	if (team?.mode !== "sessions" && team?.mode !== undefined) return false;
	if (slot.provisional) return false;
	if (slots.some((entry) => entry.pending)) return false;
	if (record.incarnation) {
		const incarnation = revision([team.createdAt, team.workspace, slot.role, slot.current, slot.history]);
		if (record.incarnation !== incarnation) return false;
	}
	return true;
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
		// t-173: the roster is the source of truth for who is currently on the team.
		// A resident assigned by roster keeps its lifecycle row in the residents pool
		// and never has its lifecycle `team` field rewritten (it is absent/empty or
		// stale), so filtering lifecycle by team drops assigned residents. Read the
		// full lifecycle (residents + lifecycle member rows) without a team filter and
		// intersect with the team's current roster holders by session id; the role
		// shown/used for role filtering is always the roster role.
		let residentRows = [];
		if (typeof lifecycle.listResidents === "function") {
			const raw = await lifecycle.listResidents();
			residentRows = Array.isArray(raw) ? raw : [];
		}
		const recordsRaw = await lifecycle.listMembers(); // full lifecycle, no team filter
		const memberRows = Array.isArray(recordsRaw) ? recordsRaw : [];
		const residentIds = new Set();
		const lifecycleById = new Map();
		for (const row of memberRows) {
			if (row === null || typeof row !== "object") continue;
			const id = memberIdOf(row);
			if (typeof id !== "string" || id === "") continue;
			lifecycleById.set(id, { kind: "member", record: row });
		}
		for (const row of residentRows) {
			if (row === null || typeof row !== "object") continue;
			const id = memberIdOf(row);
			if (typeof id !== "string" || id === "") continue;
			residentIds.add(id);
			lifecycleById.set(id, { kind: "resident", record: row });
		}
		// Defensive: a lifecycle member row carrying a resident id is still a resident
		// for recovery (real registerMember rejects resident ids, so this only guards
		// older/odd fixtures); residents are restored through resumeResident.
		for (const [id, entry] of lifecycleById) {
			if (entry.kind === "member" && (residentIds.has(id) || id.startsWith("team-agency-resident-"))) entry.kind = "resident";
		}
		const rosterHolders = [];
		for (const entry of Array.isArray(team?.roles) ? team.roles : []) {
			const id = entry?.current;
			if (typeof id !== "string" || id === "") continue;
			rosterHolders.push({ role: entry.role, id });
		}
		const matched = [];
		for (const holder of rosterHolders) {
			const entry = lifecycleById.get(holder.id);
			if (entry === undefined) continue; // ordinary session holder (e.g. coordinator): not in the lifecycle pool
			const recoverable = storedSeatRecoverable({ kind: entry.kind, holderRole: holder.role, id: holder.id, record: entry.record, team, teamName });
			matched.push({ ...holder, kind: entry.kind, record: entry.record, recoverable });
		}
		// t-175 (F1): stale/old stored seats are classified separately and never enter
		// candidates (resumeMember/setMemberAuto/resumeResident would reject them).
		const staleMatched = matched.filter((entry) => !entry.recoverable);
		const recoverableMatched = matched.filter((entry) => entry.recoverable);
		const liveMatched = recoverableMatched.filter((entry) => memberIsLive(entry.record));
		const deadMatched = recoverableMatched.filter((entry) => isDeadCandidate(entry.record));
		const candidates = deadMatched.filter((entry) => roles?.value === undefined || roles.value.includes(entry.role));
		const filteredOutByRoles = deadMatched.length - candidates.length;
		const counts = {
			rosterCurrent: rosterHolders.length,
			lifecyclePool: lifecycleById.size,
			lifecycleMembers: matched.length,
			lifecycleResidentMembers: matched.filter((entry) => entry.kind === "resident").length,
			lifecycleMemberRows: matched.filter((entry) => entry.kind === "member").length,
			recoverableCurrent: recoverableMatched.length,
			staleSeatCurrent: staleMatched.length,
			liveCurrent: liveMatched.length,
			deadCurrent: deadMatched.length,
			otherCurrent: Math.max(0, recoverableMatched.length - liveMatched.length - deadMatched.length),
			nonLifecycleCurrent: rosterHolders.length - matched.length,
			filteredOutByRoles,
			candidates: candidates.length,
			recovered: 0,
			succeeded: 0,
			failed: 0,
		};
		const candidateItems = candidates.map((entry) => ({
			team: teamName, role: entry.role, id: entry.id, sessionId: entry.id,
			desired: entry.record.desired, actual: entry.record.actual, kind: entry.kind,
			storedTeam: entry.record.team ?? null, storedRole: entry.record.role ?? null,
		}));
		const unrecoverable = staleMatched.map((entry) => ({
			team: teamName, role: entry.role, id: entry.id, sessionId: entry.id, kind: entry.kind,
			desired: entry.record.desired, actual: entry.record.actual,
			storedTeam: entry.record.team ?? null, storedRole: entry.record.role ?? null,
			reason: "seat 已变，不可由 revive-batch 恢复",
		}));
		if (!member) return { ok: true, readOnly: true, mode, candidates: candidateItems, counts, unrecoverable, reason: "调用方不是该队正式现任成员（仅非 provisional 的现任可发起恢复）：仅返回只读候选，不发起恢复。" };
		if (candidates.length === 0) {
			const roleNote = roles?.value === undefined ? "" : `；roles=${roles.value.join(",")} 过滤掉 ${filteredOutByRoles} 个 dead 现任`;
			return {
				ok: true, readOnly: false, mode, candidates: [], results: [], counts, unrecoverable,
				message: `没有可恢复候选（没有符合条件的 dead 现任成员）。计数：团队 ${teamName} roster 现任 ${counts.rosterCurrent} 人；生命周期内现任 ${counts.lifecycleMembers} 条（resident 池 ${counts.lifecycleResidentMembers} 条、成员行 ${counts.lifecycleMemberRows} 条；已活 ${counts.liveCurrent} 人、dead 现任 ${counts.deadCurrent} 人${roleNote}、其它非活非 dead 状态 ${counts.otherCurrent} 人）；seat 已变不可恢复 ${counts.staleSeatCurrent} 条（不计入候选）；非生命周期现任（普通会话，不可由生命周期恢复）${counts.nonLifecycleCurrent} 人；最终候选 ${counts.candidates} 人。dead 判定沿用 isDeadCandidate（desired 非 retired/removed/deleted 且实际非活才入选）；live-external 视为活，deleted/retired 不入选。`,
			};
		}
		if (candidates.some((entry) => entry.kind === "resident") && typeof lifecycle.resumeResident !== "function") return fail("unsupported", "lifecycle.resumeResident 不可用（无法恢复 resident 候选）。");
		if (candidates.some((entry) => entry.kind === "member")) {
			const needed = mode === "auto" ? "setMemberAuto" : "resumeMember";
			if (typeof lifecycle[needed] !== "function") return fail("unsupported", `lifecycle.${needed} 不可用（无法恢复生命周期成员候选）。`);
		}
		const preview = {
			action: "revive-batch", team: teamName, mode,
			detail: mode === "auto"
				? `批量恢复选中的 dead 现任：resident 候选经 resumeResident 立即恢复（desired=active 的 resident 生命周期记录本就 autoRevive=true，自带启动自动恢复）；生命周期成员候选经 setMemberAuto(enabled:true) 启用启动自动恢复${counts.staleSeatCurrent > 0 ? `；另有 ${counts.staleSeatCurrent} 条 lifecycle 现任因存储 seat 已变不可恢复，不在候选中` : ""}`
				: `批量恢复选中的 dead 现任：resident 候选经 resumeResident 立即恢复（desired=active 的 resident 自带启动恢复授权）；生命周期成员候选经 resumeMember 仅此次恢复（不启用启动自动恢复）${counts.staleSeatCurrent > 0 ? `；另有 ${counts.staleSeatCurrent} 条 lifecycle 现任因存储 seat 已变不可恢复，不在候选中` : ""}`,
			candidates: candidateItems,
		};
		const approved = await ask(preview);
		if (approved !== true) return fail("confirmation-denied", "恢复批次需要人类明确确认；已取消，零恢复。");
		const results = [];
		for (const item of candidateItems) {
			const role = item.role;
			const sessionId = item.id;
			// t-175 (F1): lifecycle member rows are looked up by their stored team/role;
			// only rows whose stored seat matches the current roster seat reach here.
			const seatTeam = typeof item.storedTeam === "string" && item.storedTeam !== "" ? item.storedTeam : teamName;
			const seatRole = typeof item.storedRole === "string" && item.storedRole !== "" ? item.storedRole : role;
			try {
				const result = item.kind === "resident"
					? await lifecycle.resumeResident({ sessionId }, exec, async () => true)
					: mode === "auto"
						? await lifecycle.setMemberAuto({ team: seatTeam, role: seatRole, sessionId, enabled: true }, exec, async () => true)
						: await lifecycle.resumeMember({ team: seatTeam, role: seatRole, sessionId }, exec, async () => true);
				results.push({ team: teamName, role, sessionId, kind: item.kind, ok: true, result });
			} catch (error) {
				results.push({ team: teamName, role, sessionId, kind: item.kind, ok: false, error: normalizeError(error, "lifecycle-error") });
			}
		}
		const succeeded = results.filter((entry) => entry.ok === true).length;
		const failed = results.length - succeeded;
		const finalCounts = { ...counts, recovered: succeeded, succeeded, failed };
		return { ok: true, readOnly: false, mode, candidates: preview.candidates, results, counts: finalCounts, recovered: succeeded, succeeded, failed, unrecoverable, partial: failed > 0 };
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
		if (!member) return fail("permission-denied", "只有该队正式现任成员（非 provisional）可以请求启用/撤销某成员的启动自动恢复。");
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
		const lines = [`只读候选（${result.mode ?? "resume"} 模式，${result.candidates?.length ?? 0} 项）：${result.reason ?? ""}`];
		for (const item of result.candidates ?? []) lines.push(`- ${item.team}/${item.role} · ${item.id} · actual=${item.actual ?? "?"}`);
		if (Array.isArray(result.unrecoverable) && result.unrecoverable.length > 0) lines.push(`（另有 ${result.unrecoverable.length} 条 lifecycle 现任 seat 已变不可恢复，不计入候选）`);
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
		if (result.results.length > 0 && Array.isArray(result.unrecoverable) && result.unrecoverable.length > 0) lines.push(`（另有 ${result.unrecoverable.length} 条 lifecycle 现任 seat 已变不可恢复，不在候选中）`);
		return lines.join("\n");
	}
	return "恢复操作完成。";
}
