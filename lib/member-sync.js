// F6: keep lifecycle's plugin-created member registry aligned with the roster and
// the plugin-held AgentHandles. Fail-open: warnings never fail the roster mutation.
import { describeError } from "./shared.js";
import { lifecycleFor } from "./lifecycle.js";

export async function syncLifecycleMembers({ ctx, policy, teamSession }) {
	const lifecycle = lifecycleFor(ctx);
	if (lifecycle === undefined || lifecycle === null) return [];
	const view = typeof policy.peek === "function" ? policy.peek() : policy.get();
	let members;
	try {
		members = lifecycle.listMembers();
	} catch (error) {
		if (error !== null && typeof error === "object" && error.code === "unsupported") return [];
		const line = `lifecycle 成员同步 skipped（${describeError(error)}）；本次名册写入照常生效`;
		ctx.logger?.warn?.(`team-agency: ${line}`);
		return [line];
	}
	const current = new Map();
	for (const team of view.teams ?? []) {
		for (const role of team.roles ?? []) {
			if (role.current !== null && role.current !== undefined) current.set(`${team.name}\u0000${role.role}`, role.current);
		}
	}
	const warnings = [];
	for (const record of members) {
		const key = `${record.team}\u0000${record.role}`;
		if (current.get(key) === record.id) continue;
		try {
			await lifecycle.revokeMember({ team: record.team, role: record.role, sessionId: record.id });
		} catch (error) {
			const line = `${record.team}/${record.role} · ${record.id} 撤销成员恢复授权失败（${describeError(error)}）`;
			warnings.push(line);
			ctx.logger?.warn?.(`team-agency: lifecycle revokeMember fail-open — ${line}`);
		}
	}
	for (const team of view.teams ?? []) {
		for (const role of team.roles ?? []) {
			const id = role.current;
			if (id === null || id === undefined) continue;
			if (members.some((record) => record.team === team.name && record.role === role.role && record.id === id)) continue;
			const handle = teamSession?.handles?.get?.(id);
			if (handle === undefined || handle === null) continue; // only plugin-held handles have creation evidence
			try {
				await lifecycle.registerMember({ team: team.name, role: role.role, sessionId: id }, handle);
			} catch (error) {
				const line = `${team.name}/${role.role} · ${id} 该席不可自动恢复（registerMember 失败：${describeError(error)}）；已建会话保留`;
				warnings.push(line);
				ctx.logger?.warn?.(`team-agency: lifecycle registerMember fail-open — ${line}`);
			}
		}
	}
	return warnings;
}
