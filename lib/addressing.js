// ---------------------------------------------------------------------------
// 统一寻址（t-84 F3）
//
// `targetSessionId`（单目标）与 `targets`（fan-out）共用本档的 resolveAddress：
//   - 裸会话 id：原样作为 sessionId（既有语义）；
//   - `id:<会话 id>`：显式字面 ID 形式（保留字冲突时使用，不把未知 alias 猜成角色名）；
//   - `team:<队>/<角色>`：解析为该角色现任；空缺/未注册角色 → typed no-holder 行；
//   - `team:<队>/*`：全队广播，仅该队现任协调者（allowBroadcast:false 的单目标拒绝）；
//   - `resident:<name>`：预留接口，经 options.resolveResident(name) 取得会话 id；
//     未提供解析器、未知名字、含 `*` 一律拒绝（不引入 resident 广播）。
//
// 依赖方向：本档 → shared.js / rotation.js；不导入入口或 messaging.js（无环）。
// ---------------------------------------------------------------------------

import { COORDINATOR_ROLE, describeError } from "./shared.js";
import { roleOf } from "./rotation.js";

export const TEAM_EXPR_PREFIX = "team:";
export const RESIDENT_EXPR_PREFIX = "resident:";
export const ID_EXPR_PREFIX = "id:";
/** 单次 fan-out 最多原始目标表达式数（在去重之前计；§4.1）。 */
export const FANOUT_MAX_TARGETS = 8;

function resolveResidentName(name, expr, options) {
	if (name === "" || name.includes("*") || name.includes("/")) {
		return { error: `寻址表达式 ${expr} 非法：resident:<name> 只接受单个已登记名字（不支持通配/广播）。` };
	}
	if (typeof options.resolveResident !== "function") {
		return { error: `寻址表达式 ${expr} 需要已启用的 residency 能力；当前部署未提供 resident 解析器（生命周期未启用），不能按普通会话 id 或角色名猜测。若这是字面会话 id，请用 id:${name} 显式指定。` };
	}
	let resolved;
	try {
		resolved = options.resolveResident(name);
	} catch (error) {
		return { error: `resident:${name} 解析失败（${describeError(error)}）。` };
	}
	if (resolved !== null && typeof resolved === "object" && typeof resolved.error === "string") return { error: resolved.error };
	const sessionId = typeof resolved === "string"
		? resolved
		: (resolved !== null && typeof resolved === "object" && typeof resolved.id === "string" ? resolved.id : undefined);
	if (sessionId === undefined || sessionId === "") {
		return { error: `未知 resident:${name}（不按名称猜角色或会话；请用 team_agency_summon action=list 查看）。若这是字面会话 id，请用 id:${name} 显式指定。` };
	}
	return { sessionId };
}

/**
 * 解析一个地址表达式（单目标与 targets 共用）。
 *
 * @param expr 地址字符串（裸 id / id:<id> / team:<队>/<角色> / team:<队>/* / resident:<name>）
 * @param teams policy.get().teams
 * @param caller exec.agent.id（wildcard 规则比较的身份）
 * @param options { isLive?: (id)=>boolean, resolveResident?: (name)=>string|{id}|{error}, allowBroadcast?: boolean }
 * @returns { rows } 或 { error }
 *   id 行：{ sessionId, expr }
 *   no-holder 行：{ target, outcome: "no-holder", detail }
 */
export function resolveAddress(expr, teams, caller, options = {}) {
	if (typeof expr !== "string" || expr.trim() === "") {
		return { error: "寻址表达式必须是非空字符串（会话 id、id:<会话 id>、team:<name>/<role>、team:<name>/* 或 resident:<name>）。" };
	}
	const value = expr.trim();
	const isLive = typeof options.isLive === "function" ? options.isLive : () => true;
	const allowBroadcast = options.allowBroadcast !== false;
	const teamList = Array.isArray(teams) ? teams : [];

	if (value.startsWith(ID_EXPR_PREFIX)) {
		const id = value.slice(ID_EXPR_PREFIX.length);
		if (id === "") return { error: `寻址表达式 ${value} 非法：id: 后必须给会话 id。` };
		return { rows: [{ sessionId: id, expr: value, binding: { kind: "literal", expr: value } }] };
	}
	if (value.startsWith(RESIDENT_EXPR_PREFIX)) {
		const name = value.slice(RESIDENT_EXPR_PREFIX.length);
		const resolved = resolveResidentName(name, value, options);
		if (resolved.error !== undefined) return { error: resolved.error };
		return { rows: [{ sessionId: resolved.sessionId, expr: value, binding: { kind: "resident", expr: value, name } }] };
	}
	if (!value.startsWith(TEAM_EXPR_PREFIX)) {
		// 裸字符串保持既有语义：字面会话 id（不做模糊别名猜测）。
		return { rows: [{ sessionId: value, expr: value, binding: { kind: "literal", expr: value } }] };
	}
	const body = value.slice(TEAM_EXPR_PREFIX.length);
	const slash = body.indexOf("/");
	if (slash === -1 || slash === body.length - 1) {
		return { error: `寻址表达式 ${value} 非法：形如 team:<name>/<role> 或 team:<name>/*（name 为 [a-z0-9-]+），或 resident:<name>，或直接给会话 id（保留字冲突时用 id:<会话 id> 显式指定）。` };
	}
	const name = body.slice(0, slash);
	const member = body.slice(slash + 1);
	const team = teamList.find((candidate) => candidate.name === name) ?? null;
	if (team === null) {
		return { error: `寻址表达式 ${value} 指向的团队 ${name} 不在注册表中（团队不存在：批量建 worker 会话用 /team_session；只登记已有普通会话用 team_agency_roster action=upsert-team 创建并播种 coordinator；resident 入队用 team_agency_summon action=create team=… 或 team_agency_roster action=assign；也可直接用会话 id 发送）。` };
	}
	if (member === "*") {
		if (!allowBroadcast) {
			return { error: `单目标不支持全队广播（${value}）；请改用 targets 做 fan-out 广播，或点对点寻址 team:<name>/<role> / 会话 id。` };
		}
		const coordinator = roleOf(team, COORDINATOR_ROLE);
		const incumbent = coordinator === null ? null : coordinator.current;
		if (incumbent === null || caller === undefined || caller !== incumbent) {
			return { error: `全队广播被拒绝：team:${name}/* 只能由团队 ${name} 的现任协调者会话发起（现任 ${incumbent ?? "空缺"}，当前调用会话 ${caller ?? "（无会话身份）"}）。理由（《调研》§5.3 论据 (a)）：协调者的价值部分在于策展每个 worker 看到什么，而 flash worker 最稀缺的资源是上下文——全连通群播会让每个 worker 的上下文互相污染。请点对点发送（team:<name>/<role> 或会话 id），或由协调者发起全队广播。` };
		}
		// allLiveMembers：只收已任命且当前活着的成员；空缺/离线角色由点对点寻址报告；
		// 调用方自己跳过（自投递必被 relay 拒绝）。
		const rows = [];
		const teamBase = {
			team: team.name,
			teamCreatedAt: team.createdAt ?? null,
			workspace: typeof team.workspace === "string" ? team.workspace : "",
		};
		for (const entry of team.roles) {
			if (entry.current === null || entry.current === caller) continue;
			if (!isLive(entry.current)) continue;
			rows.push({
				sessionId: entry.current, expr: value,
				binding: { kind: "team-broadcast", expr: value, ...teamBase, role: entry.role, holder: entry.current },
			});
		}
		return { rows };
	}
	const role = roleOf(team, member);
	if (role === null) {
		return { rows: [{ target: value, outcome: "no-holder", detail: `团队 ${name} 没有角色 ${member}（未注册，等同空缺）` }] };
	}
	if (role.current === null) return { rows: [{ target: value, outcome: "no-holder", detail: "该角色当前空缺" }] };
	return {
		rows: [{
			sessionId: role.current, expr: value,
			binding: {
				kind: "team-role", expr: value, team: team.name, role: member, holder: role.current,
				teamCreatedAt: team.createdAt ?? null,
				workspace: typeof team.workspace === "string" ? team.workspace : "",
			},
		}],
	};
}

/** 既有导出名：与 {@link resolveAddress} 同一实现（单目标与数组共用）。 */
export function resolveTargets(expr, teams, caller, options = {}) {
	return resolveAddress(expr, teams, caller, options);
}

/**
 * 解析整份 targets 数组：先解析全部表达式，任一表达式级拒绝即整次调用失败；
 * 按实际会话 id 去重，no-holder 行按表达式去重。
 */
export function resolveTargetList(targets, teams, caller, options = {}) {
	if (!Array.isArray(targets) || targets.length === 0) return { error: "targets 不能是空数组——给至少一个目标（会话 id、id:<会话 id>、team:<name>/<role>、team:<name>/* 或 resident:<name>）。" };
	if (targets.length > FANOUT_MAX_TARGETS) {
		return { error: `单次 fan-out 最多 ${FANOUT_MAX_TARGETS} 个目标（本次 ${targets.length} 个；§4.1 防偏离）。请拆成多次广播。` };
	}
	const rows = [];
	const seenSessions = new Set();
	const seenExpressions = new Set();
	let duplicates = 0;
	for (const item of targets) {
		if (typeof item !== "string" || item.trim() === "") {
			return { error: "targets 的每一项都必须是非空字符串（会话 id、id:<会话 id>、team:<name>/<role>、team:<name>/* 或 resident:<name>）。" };
		}
		const resolved = resolveAddress(item.trim(), teams, caller, options);
		if (resolved.error !== undefined) return { error: resolved.error };
		for (const row of resolved.rows) {
			if (row.sessionId === undefined) {
				if (seenExpressions.has(row.target)) { duplicates += 1; continue; }
				seenExpressions.add(row.target);
				rows.push(row);
				continue;
			}
			if (seenSessions.has(row.sessionId)) { duplicates += 1; continue; }
			seenSessions.add(row.sessionId);
			rows.push(row);
		}
	}
	return { rows, duplicates };
}

/** Result-row label: resolved session id, with expression when different. */
export function targetLabel(row) {
	return row.expr === row.sessionId ? row.sessionId : `${row.sessionId}（via ${row.expr}）`;
}
