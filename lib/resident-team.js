// t-171 (0.10.1): roster bindings for residents / existing sessions.
// A resident is an independent session; when it joins a team it occupies one
// ordinary team role. The roster remains the single source of truth — no new
// policy key and no lifecycle-side membership flag is written.
//
// The functions below are shared by two tool surfaces:
//   • team_agency_summon action=create team=… role=…  (new resident, optional roster seat)
//   • team_agency_roster action=assign|unassign        (existing resident or ordinary session)
// Both callers must pass the current team's writer gate result; the check is
// repeated inside the transaction (a human confirmation dialog can span minutes).

import { roleOf } from "./rotation.js";
import { applyRetire, applySetRole } from "./roster-write.js";
import { stateError } from "./state-io.js";
import { COORDINATOR_ROLE, describeError } from "./shared.js";

/**
 * t-171 fix (source ruling): assign / unassign / summon create(team) entry is
 * strictly the current coordinator's seat — `policy.writer=any` does NOT bypass
 * it. (Other legacy roster writes such as set-role keep using writerGate and
 * therefore still honour writer=any.)
 */
export function coordinatorOnlyGate(team, caller) {
	if (team === null || team === undefined || typeof team !== "object") return { error: "团队不存在：无法校验现任 coordinator。" };
	const entry = roleOf(team, COORDINATOR_ROLE);
	const incumbent = entry === null ? null : entry.current;
	if (incumbent === null || incumbent === undefined || incumbent === "") {
		return { error: `写操作被拒绝：团队 ${team.name} 的 coordinator 角色当前空缺（current=null）；assign/unassign/入队只允许该队现任 coordinator 执行。` };
	}
	if (caller === undefined || caller === null || caller === "") {
		return { error: `写操作被拒绝：团队 ${team.name} 的 assign/unassign/入队只允许该队现任 coordinator 会话 ${incumbent} 执行，而当前执行上下文没有会话身份（exec.agent.id）。` };
	}
	if (caller !== incumbent) {
		return { error: `写操作被拒绝：团队 ${team.name} 的 assign/unassign/入队只允许该队现任 coordinator 会话 ${incumbent} 执行（当前调用会话 ${caller}；即使 policy.writer=any 也不绕过本规则）。` };
	}
	return { ok: true };
}

/** The team role a session currently occupies, or null. A session can be current in multiple roles/teams. */
export function findResidentBindings(view, sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return [];
	const out = [];
	for (const team of view?.teams ?? []) {
		for (const entry of team.roles ?? []) {
			if (entry.current === sessionId) out.push({ team: team.name, role: entry.role });
		}
	}
	return out;
}

/** The first binding (used for the "a resident can hold only one seat" rule and display). */
export function findResidentBinding(view, sessionId) {
	return findResidentBindings(view, sessionId)[0] ?? null;
}

export function bindingErrorText(code, details = {}) {
	const { teamName, roleName, sessionId, existing, bound } = details;
	if (code === "team-not-found") {
		return `团队 ${teamName} 不在注册表中。团队/角色查询用 team_agency_roster action=get；建队用 /team_session 或 upsert-team；resident 入队用 team_agency_summon action=create team=… 或 team_agency_roster action=assign team=…。`;
	}
	if (code === "role-occupied") {
		return `团队 ${teamName} 的角色 ${roleName} 非空缺（现任 ${existing ?? "?"}）；assign/create(team) 只填空缺角色，不悄悄顶替现任。请改选空缺角色，或先由现任协调者用 team_agency_roster action=retire team=${teamName} role=${roleName}、或 team_agency_roster action=unassign team=${teamName} role=${roleName} 腾出角色。`;
	}
	if (code === "already-member") {
		return `resident ${sessionId ?? "?"} 已绑定团队 ${bound?.team ?? "?"} 的角色 ${bound?.role ?? "?"}；一个 resident 同时只能占一个团队角色。请先由该队现任协调者用 team_agency_roster action=unassign team=${bound?.team ?? "?"} role=${bound?.role ?? "?"} name=<resident> 解绑后再 assign（或直接对目标角色 unassign）。`;
	}
	if (code === "not-member") {
		return `会话 ${sessionId ?? "?"} 不是团队 ${teamName} 的角色 ${roleName ?? "?"} 现任，无需 unassign（或角色已空缺）。用 team_agency_roster action=get 查现任。`;
	}
	return `resident 名册操作失败（${code ?? "error"}）。`;
}

/** Pre-check before creating a resident (so a doomed create never starts a session). */
export function checkBindPreconditions({ view, teamName, roleName, targetId = null, caller, writerGate, residentOnly = true }) {
	const team = (view?.teams ?? []).find((entry) => entry.name === teamName) ?? null;
	if (team === null) return { ok: false, code: "team-not-found", message: bindingErrorText("team-not-found", { teamName }) };
	const gate = writerGate(team, caller);
	if (gate.error !== undefined) return { ok: false, code: "write-denied", message: gate.error };
	const existing = roleOf(team, roleName);
	if (existing !== null && existing.current !== null && existing.current !== targetId) {
		return { ok: false, code: "role-occupied", message: bindingErrorText("role-occupied", { teamName, roleName, existing: existing.current }) };
	}
	if (residentOnly && targetId !== null) {
		const bound = findResidentBinding(view, targetId);
		if (bound !== null && !(bound.team === teamName && bound.role === roleName)) {
			return { ok: false, code: "already-member", message: bindingErrorText("already-member", { sessionId: targetId, bound }) };
		}
	}
	// A vacant existing role must NOT look "already seated" when targetId is null
	// (new resident creation pre-check): already means a real target id already holds it.
	return { ok: true, team, already: targetId !== null && existing !== null && existing.current === targetId };
}

/**
 * Write the roster seat inside one policy transaction, then sync sections and
 * best-effort rewrite the mirror. Re-checks the rules inside the transaction.
 * Returns `{ ok:true, team, role, previous, clearedPending, mirror }` or
 * `{ ok:false, code, message }` — never throws.
 */
export async function commitBindResident({ policy, teamName, role: roleName, sessionId, note, now, writeRosterMirror, sections, residentOnly = true, writerGate, caller, expectedCreatedAt }) {
	let applied;
	let teamBefore = null;
	try {
		await policy.transact(undefined, (draft) => {
			const current = draft.teams.find((entry) => entry.name === teamName) ?? null;
			if (current === null) throw stateError("team-not-found");
			if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) throw stateError("team-changed");
			teamBefore = current;
			// t-171 fix: TOCTOU re-check — a human confirmation (summon create) can
			// span minutes and the coordinator seat may have moved meanwhile. The
			// write basis must be the fresh draft row, never the pre-dialog check.
			if (typeof writerGate === "function") {
				const gate = writerGate(current, caller);
				if (gate !== undefined && gate !== null && gate.error !== undefined) throw stateError("write-denied", gate.error);
			}
			const existing = roleOf(current, roleName);
			if (existing !== null && existing.current !== null && existing.current !== sessionId) throw stateError("role-occupied");
			if (residentOnly) {
				const bound = findResidentBinding(draft, sessionId);
				if (bound !== null && !(bound.team === teamName && bound.role === roleName)) throw stateError("already-member");
			}
			applied = applySetRole(current, { role: roleName, session: sessionId, note, now });
			draft.teams[draft.teams.indexOf(current)] = applied.team;
		});
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "roster-write-failed";
		if (code === "write-denied") {
			const detail = typeof error?.message === "string" && error.message !== "" ? error.message : "调用者已不是该队现任 coordinator";
			return { ok: false, code, message: `写前复检失败（coordinator 在确认/写入期间已变化）：${detail} 本次未落座。` };
		}
		if (code === "team-changed") return { ok: false, code, message: "写前复检失败：团队在确认/写入期间被删除或重建（createdAt 已变化）；本次未落座。" };
		const bound = code === "already-member" ? findResidentBinding(policy.get?.() ?? { teams: [] }, sessionId) : null;
		const existingRole = code === "role-occupied" ? roleOf(teamBefore ?? (policy.get?.()?.teams ?? []).find((t) => t.name === teamName) ?? { roles: [] }, roleName) : null;
		return { ok: false, code, message: bindingErrorText(code, { teamName, roleName, sessionId, bound, existing: existingRole?.current }) };
	}
	sections?.sync?.();
	let mirror = null;
	if (typeof writeRosterMirror === "function") {
		try { mirror = await writeRosterMirror(applied.team); } catch (error) { mirror = { ok: false, error: describeError(error) }; }
	}
	return { ok: true, team: applied.team, role: roleName, previous: applied.previous, clearedPending: applied.clearedPending === true, mirror };
}

/** Close one tenure and clear `current` (same pure transform as role retire). Re-checks inside the transaction. */
export async function commitUnbindResident({ policy, teamName, role: roleName, sessionId, note, now, writeRosterMirror, sections, writerGate, caller, expectedCreatedAt }) {
	let applied;
	try {
		await policy.transact(undefined, (draft) => {
			const current = draft.teams.find((entry) => entry.name === teamName) ?? null;
			if (current === null) throw stateError("team-not-found");
			if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) throw stateError("team-changed");
			if (typeof writerGate === "function") {
				const gate = writerGate(current, caller);
				if (gate !== undefined && gate !== null && gate.error !== undefined) throw stateError("write-denied", gate.error);
			}
			const existing = roleOf(current, roleName);
			if (existing === null || existing.current !== sessionId) throw stateError("not-member");
			applied = applyRetire(current, { role: roleName, note, now });
			if (applied.error !== undefined) throw stateError("not-member");
			draft.teams[draft.teams.indexOf(current)] = applied.team;
		});
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "roster-write-failed";
		if (code === "write-denied") {
			const detail = typeof error?.message === "string" && error.message !== "" ? error.message : "调用者已不是该队现任 coordinator";
			return { ok: false, code, message: `写前复检失败（coordinator 在写入期间已变化）：${detail} 本次未解绑。` };
		}
		if (code === "team-changed") return { ok: false, code, message: "写前复检失败：团队在写入期间被删除或重建（createdAt 已变化）；本次未解绑。" };
		return { ok: false, code, message: error?.code === "not-member" ? bindingErrorText("not-member", { teamName, roleName, sessionId }) : `解绑失败（${describeError(error)}）。` };
	}
	sections?.sync?.();
	let mirror = null;
	if (typeof writeRosterMirror === "function") {
		try { mirror = await writeRosterMirror(applied.team); } catch (error) { mirror = { ok: false, error: describeError(error) }; }
	}
	return { ok: true, team: applied.team, role: roleName, retired: applied.retired, mirror };
}
