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
import { describeError } from "./shared.js";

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
	return { ok: true, team, already: existing !== null && existing.current === targetId };
}

/**
 * Write the roster seat inside one policy transaction, then sync sections and
 * best-effort rewrite the mirror. Re-checks the rules inside the transaction.
 * Returns `{ ok:true, team, role, previous, clearedPending, mirror }` or
 * `{ ok:false, code, message }` — never throws.
 */
export async function commitBindResident({ policy, teamName, role: roleName, sessionId, note, now, writeRosterMirror, sections, residentOnly = true }) {
	let applied;
	let teamBefore = null;
	try {
		await policy.transact(undefined, (draft) => {
			const current = draft.teams.find((entry) => entry.name === teamName) ?? null;
			if (current === null) throw stateError("team-not-found");
			teamBefore = current;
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
export async function commitUnbindResident({ policy, teamName, role: roleName, sessionId, note, now, writeRosterMirror, sections }) {
	let applied;
	try {
		await policy.transact(undefined, (draft) => {
			const current = draft.teams.find((entry) => entry.name === teamName) ?? null;
			if (current === null) throw stateError("team-not-found");
			const existing = roleOf(current, roleName);
			if (existing === null || existing.current !== sessionId) throw stateError("not-member");
			applied = applyRetire(current, { role: roleName, note, now });
			if (applied.error !== undefined) throw stateError("not-member");
			draft.teams[draft.teams.indexOf(current)] = applied.team;
		});
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "roster-write-failed";
		return { ok: false, code, message: error?.code === "not-member" ? bindingErrorText("not-member", { teamName, roleName, sessionId }) : `解绑失败（${describeError(error)}）。` };
	}
	sections?.sync?.();
	let mirror = null;
	if (typeof writeRosterMirror === "function") {
		try { mirror = await writeRosterMirror(applied.team); } catch (error) { mirror = { ok: false, error: describeError(error) }; }
	}
	return { ok: true, team: applied.team, role: roleName, retired: applied.retired, mirror };
}
