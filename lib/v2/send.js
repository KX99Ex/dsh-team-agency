// 0.10.2 v2 team_agency_send: role-addressed in-team messaging.
//
// - Only role addresses exist (no session ids, no resident:<name>, no task/meta).
// - Sender must currently hold a role in the target team; role is derived from
//   the current incumbent, never from the model-supplied text.
// - roles[] is filtered per target: unknown/vacant/self/out-of-topology targets
//   are returned as refused(reason) and never woken; legal targets continue.
// - role:"*" is coordinator-only broadcast over all incumbent roles except the
//   sender's own; topology still isolates out-of-range targets.
// - No confirm/pairs/authorization gates for in-team send.

import { canCommunicate, COORDINATOR_ROLE } from "./team-core.js";

function fail(code, message) {
	return { ok: false, error: { code, message }, results: [] };
}

function validateSendArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "send 参数必须是对象。" } };
	const allowed = new Set(["team", "role", "roles", "message"]);
	const unknown = Object.keys(args).filter((key) => !allowed.has(key));
	if (unknown.length > 0) {
		return { error: { code: "invalid-args", message: `team_agency_send 只接受 team、role 或 roles[]、message；不接受字段：${unknown.join("、")}（send 只按角色寻址，不发 session id / resident:<name>，不支持 task/meta）。` } };
	}
	if (typeof args.team !== "string" || args.team.trim() === "") return { error: { code: "invalid-args", message: "send 需要 team（团队名）。" } };
	if (typeof args.message !== "string" || args.message.trim() === "") return { error: { code: "invalid-args", message: "send 需要非空 message 正文。" } };
	const hasRole = args.role !== undefined;
	const hasRoles = args.roles !== undefined;
	if (hasRole === hasRoles) return { error: { code: "invalid-args", message: "send 需要 role（单个角色名或 \"*\"）或 roles（非空角色名数组）之一，二者互斥。" } };
	if (hasRole && (typeof args.role !== "string" || args.role.trim() === "")) return { error: { code: "invalid-args", message: "role 必须是非空字符串（角色名；广播用 \"*\"）。" } };
	if (hasRoles) {
		if (!Array.isArray(args.roles) || args.roles.length === 0) return { error: { code: "invalid-args", message: "roles 必须是非空角色名数组。" } };
		if (args.roles.some((role) => typeof role !== "string" || role.trim() === "")) return { error: { code: "invalid-args", message: "roles 的每一项都必须是非空字符串角色名。" } };
	}
	return {
		value: {
			team: args.team.trim(),
			message: args.message,
			...(hasRole ? { broadcast: args.role === "*", role: args.role === "*" ? undefined : args.role } : { roles: args.roles.map((role) => role.trim()) }),
		},
	};
}

/**
 * Execute team_agency_send. Returns { ok, results, delivered, refused, team?, sender?, senderRole?, error? }
 * Each result: { role, sessionId, status: "delivered"|"refused", mode?, reason?, detail? }.
 */
export async function runSend({ core, delivery, args, sender, signal } = {}) {
	const validated = validateSendArgs(args);
	if (validated.error !== undefined) return fail(validated.error.code, validated.error.message);
	const input = validated.value;
	if (typeof sender !== "string" || sender.trim() === "") return fail("invalid-caller", "无法确定发送者会话（exec.agent.id 缺失）。");
	if (core === undefined || typeof core.listTeams !== "function" || typeof core.getTeam !== "function") return fail("unsupported", "团队核心未注入。");
	if (delivery === undefined || typeof delivery.ensureLive !== "function" || typeof delivery.enqueue !== "function") return fail("unsupported", "投递层未注入。");

	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`);
	}
	const team = teams.find((entry) => entry.name === input.team);
	if (team === undefined) return fail("team-not-found", `团队不存在：${input.team}`);
	const senderSeat = team.roles.find((role) => role.current === sender);
	if (senderSeat === undefined) return fail("not-member", `会话 ${sender} 不是团队 ${team.name} 的任何角色现任，不能以该队成员身份发送。`);
	const senderRole = senderSeat.role;

	if (input.broadcast) {
		if (senderRole !== COORDINATOR_ROLE) return fail("broadcast-coordinator-only", `广播 role:"*" 仅该队现任 coordinator 可用；你在团队 ${team.name} 的角色是 ${senderRole}。`);
	}

	const results = [];
	const refused = (role, sessionId, reason, detail) => {
		results.push({ role, sessionId: sessionId ?? null, status: "refused", reason, ...(detail === undefined ? {} : { detail }) });
	};

	// Resolve targets BEFORE waking anyone; invalid targets are filtered out.
	const validTargets = [];
	const considerRole = (roleName, { broadcast = false } = {}) => {
		if (roleName === "*") {
			refused("*", null, "invalid-target", "roles[] 不接受 *；广播请用 role:\"*\"（仅 coordinator）。");
			return;
		}
		const seat = team.roles.find((entry) => entry.role === roleName);
		if (seat === undefined) {
			refused(roleName, null, "role-not-found", "团队不存在该角色（send 只接受角色名，不接受 session id / resident:<name>）。");
			return;
		}
		const current = typeof seat.current === "string" && seat.current !== "" ? seat.current : null;
		if (roleName === senderRole || current === sender) {
			refused(roleName, current, "self", "不能发给自己的角色/会话。");
			return;
		}
		if (current === null) {
			refused(roleName, null, "vacant", "目标角色当前空缺（vacant）。");
			return;
		}
		if (!canCommunicate(team, senderRole, roleName)) {
			refused(roleName, current, "not-in-range", `拓扑不允许 ${senderRole} → ${roleName}（仅 all 全通或 custom 有向边可通）。`);
			return;
		}
		if (validTargets.some((target) => target.role === roleName)) return;
		// Keep results in input order: reserve this slot now, fill it after delivery.
		const resultIndex = results.length;
		results.push({ role: roleName, sessionId: current, status: "pending" });
		validTargets.push({ role: roleName, sessionId: current, broadcast, resultIndex });
	};

	if (input.broadcast) {
		for (const seat of team.roles) {
			if (typeof seat.current !== "string" || seat.current === "") continue;
			if (seat.current === sender || seat.role === senderRole) continue;
			considerRole(seat.role, { broadcast: true });
		}
	} else if (input.roles !== undefined) {
		const seen = new Set();
		for (const roleName of input.roles) {
			if (seen.has(roleName)) continue;
			seen.add(roleName);
			considerRole(roleName, { broadcast: false });
		}
	} else {
		considerRole(input.role, { broadcast: false });
	}

	// Deliver each legal target, re-validating everything after any cold wake-up.
	for (const target of validTargets) {
		let live;
		try {
			live = await delivery.ensureLive(target.sessionId, { signal });
		} catch (error) {
			live = { ok: false, reason: "resume-failed", detail: String(error?.message ?? error) };
		}
		if (live?.ok !== true) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: live?.reason ?? "resume-failed", ...(live?.detail === undefined ? {} : { detail: live.detail }) };
			continue;
		}
		let freshTeam;
		try {
			freshTeam = await core.getTeam(team.id);
		} catch (error) {
			refused(target.role, target.sessionId, error?.code ?? "store-error", `恢复后重验读取团队失败：${error?.message ?? error}`);
			continue;
		}
		if (freshTeam === null || freshTeam === undefined) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "team-changed", detail: "恢复后重验：团队已被删除。" };
			continue;
		}
		const freshSender = freshTeam.roles.find((entry) => entry.current === sender);
		if (freshSender === undefined || freshSender.role !== senderRole) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "sender-changed", detail: "恢复后重验：发送者已不再担任原角色。" };
			continue;
		}
		const freshTarget = freshTeam.roles.find((entry) => entry.role === target.role);
		if (freshTarget === undefined || freshTarget.current !== target.sessionId) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "target-changed", detail: "恢复后重验：目标角色现任已变化。" };
			continue;
		}
		if (target.sessionId === sender) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "self", detail: "不能发给自己的会话。" };
			continue;
		}
		if (!canCommunicate(freshTeam, senderRole, target.role)) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "not-in-range", detail: `恢复后重验：拓扑不允许 ${senderRole} → ${target.role}。` };
			continue;
		}
		const actualId = live.agent?.id ?? live.agent?.session?.header?.id ?? live.agent?.session?.id;
		if (actualId !== target.sessionId) {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: "resume-id-mismatch", detail: `恢复后实际 id=${String(actualId)}（预期 ${target.sessionId}）。` };
			continue;
		}
		const outcome = delivery.enqueue(live.agent, { senderId: sender, text: input.message, kind: "team", teamName: freshTeam.name, fromRole: senderRole });
		if (outcome.status === "delivered") {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "delivered", mode: outcome.mode };
		} else {
			results[target.resultIndex] = { role: target.role, sessionId: target.sessionId, status: "refused", reason: outcome.reason ?? "enqueue-failed", detail: outcome.detail ?? "入队失败" };
		}
	}

	const delivered = results.filter((entry) => entry.status === "delivered").length;
	const refusedCount = results.length - delivered;
	return { ok: delivered > 0, results, delivered, refused: refusedCount, team: team.name, sender, senderRole, broadcast: input.broadcast === true };
}

function describeResult(entry) {
	if (entry.status === "delivered") {
		const how = entry.mode === "steer" ? "目标正在运行，消息将在步边界注入当前回合" : "目标空闲，已唤醒目标会话并作为新回合处理";
		return `- delivered 角色 ${entry.role}（会话 ${entry.sessionId}）：已投递（${how}）`;
	}
	return `- refused 角色 ${entry.role}${entry.sessionId === null || entry.sessionId === undefined ? "（无现任）" : `（会话 ${entry.sessionId}）`}：reason=${entry.reason}${entry.detail ? `（${entry.detail}）` : ""}`;
}

export function formatSendResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.error !== undefined) return `发送失败 [${result.error.code}]：${result.error.message}`;
	const header = `发送完成：已投递 ${result.delivered} / 拒绝 ${result.refused}（团队 ${result.team}，发送角色 ${result.senderRole}${result.broadcast ? "，广播" : ""}）`;
	return [header, ...result.results.map(describeResult)].join("\n");
}
