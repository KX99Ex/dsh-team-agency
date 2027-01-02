// 0.10.2 Step 1 — team structure core (isolated from the 0.10.1 tool/policy code).
//
// Data model (interfaces §1):
//   Team { id, name, teamRoot, createdAt, topology, contextMode, contextWatch?,
//          instructions, roles: [{ role, current, history: [{session, from, until, note?}], duty }] }
//
// Role `duty` (0.10.2 Step 2c) is purely guidance text stored on the role; it
// never participates in permission/topology decisions. When setRole /
// claimVacantRole binds a session, an injected `injectRoleDuty` hook snapshots
// the role's current duty for that session (the plugin's prompt section reads
// the snapshot, see duty.js). Editing duty/clearRole/removeRole never touches
// existing snapshots; the next binding re-snapshots. If the hook throws, the
// binding fails with `duty-inject-failed` and the roster is not changed (the
// hook itself is expected to roll back any partial snapshot write).
//
// All mutations are serialized by a short roster-wide file lock (also used for
// teamRoot uniqueness checks) and, for team-scoped writes, a per-team file lock.
// Reads/writes of the new team registry never touch the legacy policy.json, and
// this module does not register any model-facing tool (step 2). The only way to
// change `instructions` after creation is the explicit `core.human` entry.

import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { atomicJson, readOptional, revision, stateError, withFileLock } from "../state-io.js";
import { createRoleDutyBinder } from "./duty.js";
import { TEAM_NAME_RE, TEAM_ID_RE, validateTeamName, validateRoleName, normalizeRoleDuty, normalizeTeamRoot, normalizeTopology, normalizeContextMode, normalizeContextWatch, isStrictIsoTimestamp } from "./team-validate.js";

export const TEAM_STORE_SCHEMA = "dsh-team-agency/teams-v2";
export const COORDINATOR_ROLE = "coordinator";
export const CONTEXT_MODES = Object.freeze(["compact", "handoff-alert"]);
export const TOPOLOGY_MODES = Object.freeze(["all", "custom"]);
export const CACHE_MISS_WARNING = "团队指令已更新：成员上下文前缀缓存将 miss（已装配的旧上下文可能保留到重建）。";
export const TEAMS_V2_FILENAME = "teams-v2.json";
export function teamsV2FilePath(teamAgencyHome) {
	return path.join(teamAgencyHome, TEAMS_V2_FILENAME);
}


function isoNow(now) {
	const value = typeof now === "function" ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
	return date.toISOString();
}

function isoFromLegacy(value, field) {
	if (typeof value === "number" && Number.isFinite(value)) {
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) throw stateError("invalid-legacy-team", `${field} 是无效时间戳`);
		return date.toISOString();
	}
	if (typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
	throw stateError("invalid-legacy-team", `${field} 不是有效时间`);
}

export { validateTeamName, validateRoleName, normalizeRoleDuty, normalizeTeamRoot, normalizeTopology, normalizeContextMode, normalizeContextWatch };

export function canCommunicate(team, fromRole, toRole) {
	if (team === null || typeof team !== "object") return false;
	if (typeof fromRole !== "string" || fromRole === "" || typeof toRole !== "string" || toRole === "") return false;
	const topology = team.topology;
	if (topology === null || typeof topology !== "object") return false;
	if (topology.mode === "all") return true;
	if (topology.mode !== "custom" || !Array.isArray(topology.edges)) return false;
	return topology.edges.some((edge) => edge?.from === fromRole && edge?.to === toRole);
}

export function resolveRoleInTeam(team, roleName) {
	if (team === null || typeof team !== "object" || !Array.isArray(team.roles)) throw stateError("team-not-found", "团队不存在");
	const entry = team.roles.find((role) => role?.role === roleName);
	if (entry === undefined) throw stateError("role-not-found", `角色不存在：${roleName}`);
	if (typeof entry.current !== "string" || entry.current === "") throw stateError("role-vacant", `角色空缺：${roleName}`);
	return entry.current;
}

function clone(value) {
	return structuredClone(value);
}

function emptyState() {
	return { schema: TEAM_STORE_SCHEMA, teams: [] };
}

function assertStateShape(doc) {
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw stateError("store-corrupt", "团队存储不是对象");
	if (doc.schema !== TEAM_STORE_SCHEMA) throw stateError("store-corrupt", `团队存储 schema 不匹配：${String(doc.schema)}`);
	if (!Array.isArray(doc.teams)) throw stateError("store-corrupt", "团队存储缺少 teams 数组");
	const ids = new Set();
	const names = new Set();
	for (const team of doc.teams) {
		if (team === null || typeof team !== "object" || Array.isArray(team)) {
			throw stateError("store-corrupt", "团队存储含有损坏的 team 记录");
		}
		const where = typeof team.name === "string" ? `team ${team.name}` : "team";
		if (typeof team.id !== "string" || !TEAM_ID_RE.test(team.id)) throw stateError("store-corrupt", `${where}: id 缺失或非法`);
		if (typeof team.name !== "string" || !TEAM_NAME_RE.test(team.name)) throw stateError("store-corrupt", `${where}: name 缺失或非法`);
		if (typeof team.teamRoot !== "string" || team.teamRoot === "" || !path.isAbsolute(team.teamRoot)) throw stateError("store-corrupt", `${where}: teamRoot 缺失或不是绝对路径`);
		if (!isStrictIsoTimestamp(team.createdAt)) throw stateError("store-corrupt", `${where}: createdAt 缺失或非法`);
		if (typeof team.instructions !== "string") throw stateError("store-corrupt", `${where}: instructions 不是字符串`);
		try {
			const contextMode = normalizeContextMode(team.contextMode);
			normalizeTopology(team.topology);
			normalizeContextWatch(team.contextWatch, contextMode);
		} catch (error) {
			throw stateError("store-corrupt", `${where}: topology/contextMode/contextWatch 非法（${error?.message ?? error}）`);
		}
		if (ids.has(team.id)) throw stateError("store-corrupt", `团队存储 team id 重复：${team.id}`);
		ids.add(team.id);
		if (names.has(team.name)) throw stateError("store-corrupt", `团队存储 team name 重复：${team.name}`);
		names.add(team.name);
		if (!Array.isArray(team.roles)) throw stateError("store-corrupt", `${where}: roles 不是数组`);
		const roleNames = new Set();
		for (const role of team.roles) {
			if (role === null || typeof role !== "object" || typeof role.role !== "string" || !Array.isArray(role.history)) {
				throw stateError("store-corrupt", "团队存储含有损坏的 role 记录");
			}
			try {
				validateRoleName(role.role, { allowCoordinator: true });
			} catch (error) {
				throw stateError("store-corrupt", `${where}: 角色名非法（${error?.message ?? error}）`);
			}
			if (roleNames.has(role.role)) throw stateError("store-corrupt", `${where}: 角色重复 ${role.role}`);
			roleNames.add(role.role);
			if (role.current !== null && (typeof role.current !== "string" || role.current.trim() === "")) throw stateError("store-corrupt", `${where}/${role.role}: current 非法`);
			if (role.duty !== undefined && typeof role.duty !== "string") throw stateError("store-corrupt", `${where}/${role.role}: duty 不是字符串`);
			for (const entry of role.history) {
				if (entry === null || typeof entry !== "object" || typeof entry.session !== "string" || entry.session === "" || !isStrictIsoTimestamp(entry.from) || (entry.until !== null && !isStrictIsoTimestamp(entry.until))) {
					throw stateError("store-corrupt", `${where}/${role.role}: history 记录损坏`);
				}
			}
		}
		if (!roleNames.has(COORDINATOR_ROLE)) throw stateError("store-corrupt", `${where}: 缺少 coordinator 角色`);
	}
	return doc;
}

function closeOpenHistory(role, oldSession, nowIso) {
	for (let i = role.history.length - 1; i >= 0; i -= 1) {
		const entry = role.history[i];
		if (entry?.session === oldSession && entry.until === null) {
			entry.until = nowIso;
			return;
		}
	}
	throw stateError("history-inconsistent", `角色 ${role.role} 的现任 ${oldSession} 没有未关闭的 history 记录`);
}

function sameCanonicalRoot(a, b) {
	return a.key === b.key;
}

// Precise, human-readable reason why a delete-team confirmation is stale.
function describeTeamChange(before, after) {
	const reasons = [];
	if (before.name !== after.name) reasons.push(`team name 变更（${before.name} → ${after.name}）`);
	if (before.teamRoot !== after.teamRoot) reasons.push("teamRoot 变更");
	if (revision(before.topology) !== revision(after.topology)) reasons.push("topology 变更");
	if (before.contextMode !== after.contextMode) reasons.push("contextMode 变更");
	if (revision(before.contextWatch ?? null) !== revision(after.contextWatch ?? null)) reasons.push("contextWatch 变更");
	if (before.instructions !== after.instructions) reasons.push("instructions 变更");
	if (before.createdAt !== after.createdAt) reasons.push("createdAt 变更");
	const beforeRoles = new Map((Array.isArray(before.roles) ? before.roles : []).map((role) => [role.role, role]));
	const afterRoles = new Map((Array.isArray(after.roles) ? after.roles : []).map((role) => [role.role, role]));
	const added = [...afterRoles.keys()].filter((role) => !beforeRoles.has(role));
	const removed = [...beforeRoles.keys()].filter((role) => !afterRoles.has(role));
	if (added.length > 0) reasons.push(`新增角色：${added.join("、")}`);
	if (removed.length > 0) reasons.push(`删除角色：${removed.join("、")}`);
	for (const [roleName, now] of afterRoles) {
		const old = beforeRoles.get(roleName);
		if (old === undefined) continue;
		if (old.current !== now.current) reasons.push(`角色 ${roleName} 现任变更（${old.current ?? "空缺"} → ${now.current ?? "空缺"}）`);
		else if (revision(old.history) !== revision(now.history)) reasons.push(`角色 ${roleName} 任期史变更`);
		if ((old.duty ?? "") !== (now.duty ?? "")) reasons.push(`角色 ${roleName} 职责（duty）变更`);
	}
	return reasons.length > 0 ? reasons.join("；") : "团队内容已变化";
}

function assertTeamId(teamId) {
	if (typeof teamId !== "string" || !TEAM_ID_RE.test(teamId)) {
		throw stateError("invalid-team-id", "teamId 非法");
	}
	return teamId;
}

function assertCaller(caller) {
	if (typeof caller !== "string" || caller.trim() === "") throw stateError("invalid-caller", "必须提供调用者 sessionId");
	return caller;
}

export function createTeamCore(options = {}) {
	if (typeof options.dataFile !== "string" || !path.isAbsolute(options.dataFile)) throw stateError("store-unavailable", "createTeamCore 需要 dataFile 绝对路径");
	const dataFile = path.resolve(options.dataFile);
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const generateId = options.generateId ?? (() => randomUUID());
	const sessionExists = options.sessionExists;
	const inFlightTasks = options.inFlightTasks;
	const dutyBinder = createRoleDutyBinder(options.injectRoleDuty);
	const defaultConfirm = options.confirm;

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	async function withRetryLock(file, work) {
		const deadline = Date.now() + lockTimeoutMs;
		for (;;) {
			try {
				return await withFileLock(file, work);
			} catch (error) {
				if (error?.code !== "busy" || Date.now() >= deadline) throw error;
				await sleep(5);
			}
		}
	}

	function withRosterLock(work) {
		mkdirSync(path.dirname(dataFile), { recursive: true });
		return withRetryLock(dataFile, work);
	}

	async function withTeamLock(teamId, work) {
		assertTeamId(teamId);
		return withRetryLock(`${dataFile}.team-${teamId}`, work);
	}

	function readState() {
		const raw = readOptional(dataFile);
		if (raw === null) return emptyState();
		let doc;
		try {
			doc = JSON.parse(raw);
		} catch (error) {
			throw stateError("store-corrupt", `团队存储 JSON 损坏：${error?.message ?? error}`);
		}
		const checked = assertStateShape(doc);
		// Backward-compatible read of teams saved before duty/contextWatch existed:
		// missing duty normalizes to ""; a handoff-alert team without contextWatch
		// normalizes to the default {thresholdPercent:70, roles:"all"} (purely
		// additive fields; never corrupt).
		for (const team of checked.teams) {
			for (const role of team.roles) if (typeof role.duty !== "string") role.duty = "";
			if (team.contextMode === "handoff-alert") team.contextWatch = normalizeContextWatch(team.contextWatch, "handoff-alert");
		}
		return checked;
	}

	async function writeState(doc) {
		mkdirSync(path.dirname(dataFile), { recursive: true });
		await atomicJson(dataFile, doc);
	}

	function findTeam(state, teamId) {
		assertTeamId(teamId);
		const team = state.teams.find((entry) => entry.id === teamId);
		if (team === undefined) throw stateError("team-not-found", `团队不存在：${teamId}`);
		return team;
	}

	function assertCoordinator(team, caller) {
		assertCaller(caller);
		const slot = team.roles.find((role) => role.role === COORDINATOR_ROLE);
		if (!slot || typeof slot.current !== "string" || slot.current === "") {
			throw stateError("coordinator-vacant", `团队 ${team.name} 的 coordinator 空缺，需人工在设置侧修复`);
		}
		if (slot.current !== caller) throw stateError("not-coordinator", `只有团队 ${team.name} 的现任 coordinator 可以执行该操作`);
	}

	async function hasInFlight(filter) {
		// In-flight hook contract (fail-closed):
		//   true                     -> in-flight tasks exist -> in-flight-task
		//   false | undefined | null -> no in-flight tasks
		//   anything else / throw    -> in-flight-check-failed (never "no tasks")
		// The hook may be a function, {hasInFlight(filter)} or {has(filter)}.
		if (inFlightTasks === undefined || inFlightTasks === null) return false;
		let result;
		try {
			if (typeof inFlightTasks === "function") result = await inFlightTasks(filter);
			else if (typeof inFlightTasks.hasInFlight === "function") result = await inFlightTasks.hasInFlight(filter);
			else if (typeof inFlightTasks.has === "function") result = await inFlightTasks.has(filter);
			else throw new Error("inFlightTasks 必须为函数或含 hasInFlight/has 的对象");
		} catch (error) {
			throw stateError("in-flight-check-failed", `无法检查在飞任务：${error?.message ?? error}`);
		}
		if (result === true) throw stateError("in-flight-task", "该角色/团队仍有在飞任务，请先由原 assignee 完成或合法 abandon");
		if (result === false || result === undefined || result === null) return false;
		const kind = Array.isArray(result) ? "array" : typeof result;
		throw stateError("in-flight-check-failed", `在飞检查 hook 返回了非法值（${kind}）：必须为 true（有在飞）或 false/undefined/null（无在飞）`);
	}

	async function assertSessionExists(sessionId) {
		if (typeof sessionId !== "string" || sessionId.trim() === "") throw stateError("invalid-session-id", "sessionId 必须是非空字符串");
		if (typeof sessionExists !== "function") throw stateError("session-store-unavailable", "未注入 sessionExists，无法验证 sessionId 是否真实存在");
		let exists;
		try {
			exists = await sessionExists(sessionId);
		} catch (error) {
			throw stateError("session-store-unavailable", `无法验证 session 是否存在：${error?.message ?? error}`);
		}
		if (exists !== true) throw stateError("session-not-found", `session 不存在：${sessionId}`);
	}

	function assertRootUnique(state, normalized, exceptTeamId = undefined) {
		for (const team of state.teams) {
			if (exceptTeamId !== undefined && team.id === exceptTeamId) continue;
			let existing;
			try {
				existing = normalizeTeamRoot(team.teamRoot);
			} catch (error) {
				throw stateError("store-corrupt", `已存团队 ${team.name} 的 teamRoot 无效：${error?.message ?? error}`);
			}
			if (sameCanonicalRoot(existing, normalized)) {
				throw stateError("team-root-conflict", `teamRoot 已被团队 ${team.name} 使用（规范化后必须唯一）：${normalized.path}`);
			}
		}
	}

	function assertNoOrdinarySeatForNewCoordinator(state, caller) {
		for (const team of state.teams) {
			for (const role of team.roles) {
				if (role.role !== COORDINATOR_ROLE && role.current === caller) {
					throw stateError("ordinary-seat-conflict", `会话 ${caller} 已占团队 ${team.name} 的普通角色 ${role.role}，请先解除再建队（不能同时兼任普通席位与新 coordinator）`);
				}
			}
		}
	}

	async function createTeam(input, callerSessionId) {
		if (input === null || typeof input !== "object" || Array.isArray(input)) throw stateError("invalid-args", "createTeam 需要参数对象");
		const caller = assertCaller(callerSessionId);
		const name = validateTeamName(input.name);
		const topology = normalizeTopology(input.topology);
		const contextMode = normalizeContextMode(input.contextMode);
		const contextWatch = normalizeContextWatch(input.contextWatch, contextMode);
		// Team instructions are human-only (design §14): the model-facing createTeam
		// path never accepts them. Initial text is set afterwards through
		// core.human.setTeamInstructions (explicit human confirm).
		if (input.instructions !== undefined) throw stateError("instructions-human-only", "createTeam 不接受 instructions：团队指令只能由人工通过 core.human.setTeamInstructions 设置（需确认）");
		// Validate path syntax before entering the lock; canonical resolution happens under the lock.
		normalizeTeamRoot(input.teamRoot);
		return withRosterLock(async () => {
			const state = readState();
			if (state.teams.some((team) => team.name === name)) throw stateError("team-name-conflict", `团队名已存在：${name}`);
			assertNoOrdinarySeatForNewCoordinator(state, caller);
			const root = normalizeTeamRoot(input.teamRoot);
			assertRootUnique(state, root);
			const createdAt = isoNow(now);
			let id = String(generateId());
			if (!TEAM_ID_RE.test(id) || state.teams.some((team) => team.id === id)) throw stateError("invalid-team-id", "生成的 team id 非法或冲突");
			const team = {
				id, name, teamRoot: root.path, createdAt, topology, contextMode,
				...(contextMode === "handoff-alert" ? { contextWatch } : {}),
				instructions: "",
				roles: [{ role: COORDINATOR_ROLE, current: caller, history: [{ session: caller, from: createdAt, until: null }], duty: "" }],
			};
			state.teams.push(team);
			await writeState(state);
			return clone(team);
		});
	}

	async function validateTeamRoot(teamRoot) {
		const root = normalizeTeamRoot(teamRoot);
		return withRosterLock(async () => {
			const state = readState();
			assertRootUnique(state, root);
			return root.path;
		});
	}

	async function addRole(teamId, roleName, caller, duty = "") {
		assertTeamId(teamId);
		assertCaller(caller);
		validateRoleName(roleName);
		const normalizedDuty = normalizeRoleDuty(duty === undefined || duty === null ? "" : duty);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			validateRoleName(roleName);
			if (team.roles.some((role) => role.role === roleName)) throw stateError("role-exists", `角色已存在：${roleName}`);
			team.roles.push({ role: roleName, current: null, history: [], duty: normalizedDuty });
			await writeState(state);
			return clone(team);
		}));
	}

	/** Edit a role's duty text. Never touches already-bound sessions' snapshots. */
	async function setRoleDuty(teamId, roleName, duty, caller) {
		assertTeamId(teamId);
		assertCaller(caller);
		validateRoleName(roleName, { allowCoordinator: true });
		const normalizedDuty = normalizeRoleDuty(duty);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			const role = team.roles.find((entry) => entry.role === roleName);
			if (role === undefined) throw stateError("role-not-found", `角色不存在：${roleName}`);
			role.duty = normalizedDuty;
			await writeState(state);
			return clone(team);
		}));
	}

	/**
	 * Update a handoff-alert team's contextWatch (thresholdPercent and/or roles).
	 * Coordinator-only, strict validation (integer 1..99, existing non-coordinator
	 * roles when given explicitly). The optional checkThreshold hook runs inside
	 * the lock BEFORE the write and may reject with invalid-threshold (zero write);
	 * it is used to validate the new threshold against the currently active,
	 * visible windows of the in-scope sessions.
	 */
	async function setContextWatch(teamId, patch, caller, callOptions = {}) {
		assertTeamId(teamId);
		assertCaller(caller);
		if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw stateError("invalid-args", "setContextWatch 需要补丁对象 {thresholdPercent?, roles?}");
		for (const key of Object.keys(patch)) {
			if (key !== "thresholdPercent" && key !== "roles") throw stateError("invalid-args", `setContextWatch 不接受字段：${key}`);
		}
		if (patch.thresholdPercent === undefined && patch.roles === undefined) throw stateError("invalid-args", "setContextWatch 需要 thresholdPercent 或 roles（至少一个）");
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			if (team.contextMode !== "handoff-alert") throw stateError("invalid-context-watch", "contextWatch 仅用于 handoff-alert 模式");
			const current = normalizeContextWatch(team.contextWatch, "handoff-alert");
			let roles = current.roles;
			if (patch.roles !== undefined) {
				roles = patch.roles;
			} else if (Array.isArray(current.roles)) {
				// Roles deleted since the watch was set are ignored on a threshold-only
				// update; if none remain, ask the coordinator to re-specify explicitly.
				const existing = current.roles.filter((role) => team.roles.some((seat) => seat.role === role));
				if (existing.length === 0) throw stateError("invalid-context-watch", "contextWatch.roles 中的角色均已不存在，请显式重新指定 roles（或设为 \"all\"）");
				roles = existing;
			}
			const candidate = { thresholdPercent: patch.thresholdPercent === undefined ? current.thresholdPercent : patch.thresholdPercent, roles };
			const normalized = normalizeContextWatch(candidate, "handoff-alert");
			if (Array.isArray(normalized.roles)) {
				for (const roleName of normalized.roles) {
					if (!team.roles.some((seat) => seat.role === roleName)) throw stateError("role-not-found", `角色不存在：${roleName}`);
				}
			}
			if (typeof callOptions.checkThreshold === "function") await callOptions.checkThreshold({ team, contextWatch: normalized });
			team.contextWatch = normalized;
			await writeState(state);
			return clone(team);
		}));
	}

	async function removeRole(teamId, roleName, caller) {
		assertTeamId(teamId);
		assertCaller(caller);
		if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "coordinator 角色不可删除或修改");
		validateRoleName(roleName);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "coordinator 角色不可删除或修改");
			const index = team.roles.findIndex((role) => role.role === roleName);
			if (index === -1) throw stateError("role-not-found", `角色不存在：${roleName}`);
			const [role] = team.roles.slice(index, index + 1);
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			if (typeof role.current === "string" && role.current !== "") throw stateError("role-occupied", `角色 ${roleName} 仍有现任，请先 clearRole 清空后再删除`);
			team.roles.splice(index, 1);
			if (team.topology?.mode === "custom" && Array.isArray(team.topology.edges)) {
				team.topology.edges = team.topology.edges.filter((edge) => edge.from !== roleName && edge.to !== roleName);
			}
			await writeState(state);
			return clone(team);
		}));
	}

	async function setRole(teamId, roleName, sessionId, caller) {
		assertTeamId(teamId);
		assertCaller(caller);
		if (typeof sessionId !== "string" || sessionId.trim() === "") throw stateError("invalid-session-id", "sessionId 必须是非空字符串");
		if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "不能修改 coordinator 角色本身（不允许改自己/自换）");
		validateRoleName(roleName);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "不能修改 coordinator 角色本身（不允许改自己/自换）");
			const role = team.roles.find((entry) => entry.role === roleName);
			if (role === undefined) throw stateError("role-not-found", `角色不存在：${roleName}`);
			if (role.current === sessionId) {
				// Roster unchanged (idempotent), but an explicit set-role is the
				// trigger that refreshes the session's duty snapshot to the role's
				// current duty (so editing duty + re-set-role same incumbent works).
				const nowIso = isoNow(now);
				if (dutyBinder !== null) await dutyBinder.bind({ team, role, sessionId, nowIso });
				return clone(team);
			}
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			await assertSessionExists(sessionId);
			// Re-check in-flight AFTER the host await: a task may have started while
			// sessionExists was awaiting listSessions. Never replace a role whose
			// seat currently has an open task (the write must not race the guard).
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			for (const other of state.teams) {
				for (const otherRole of other.roles) {
					if (otherRole.current !== sessionId) continue;
					if (otherRole.role === COORDINATOR_ROLE) {
						throw stateError("coordinator-seat-conflict", `会话 ${sessionId} 是团队 ${other.name} 的 coordinator，不能再兼任普通角色（多队 coordinator 只可任 coordinator）`);
					}
					throw stateError("ordinary-seat-conflict", `会话 ${sessionId} 已占团队 ${other.name} 的普通角色 ${otherRole.role}（同一时间只能占一个普通席位）`);
				}
			}
			const nowIso = isoNow(now);
			if (typeof role.current === "string" && role.current !== "") closeOpenHistory(role, role.current, nowIso);
			role.current = sessionId;
			role.history.push({ session: sessionId, from: nowIso, until: null });
			if (dutyBinder === null) await writeState(state);
			else {
				const injection = await dutyBinder.bind({ team, role, sessionId, nowIso });
				await dutyBinder.commit(writeState, state, injection, () => hasInFlight({ teamId, teamName: team.name, role: roleName }));
			}
			return clone(team);
		}));
	}

	async function clearRole(teamId, roleName, caller) {
		assertTeamId(teamId);
		assertCaller(caller);
		if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "不能清空 coordinator 角色本身（coordinator 空缺仅由人工设置侧修复）");
		validateRoleName(roleName);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "不能清空 coordinator 角色本身");
			const role = team.roles.find((entry) => entry.role === roleName);
			if (role === undefined) throw stateError("role-not-found", `角色不存在：${roleName}`);
			if (role.current === null || role.current === "") return clone(team); // already vacant
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			const nowIso = isoNow(now);
			closeOpenHistory(role, role.current, nowIso);
			role.current = null;
			await writeState(state);
			return clone(team);
		}));
	}

	// Conditional bind for a vacant seat (used by summon after creating a
	// session): atomically re-check under roster+team locks that the role is
	// still vacant, caller is still that team's coordinator, the session exists,
	// and the session holds no other seat. Never overwrites an incumbent; on any
	// race the caller gets role-occupied (or another specific error) and the
	// existing incumbent is preserved.
	async function claimVacantRole(teamId, roleName, sessionId, caller) {
		assertTeamId(teamId);
		assertCaller(caller);
		if (typeof sessionId !== "string" || sessionId.trim() === "") throw stateError("invalid-session-id", "sessionId 必须是非空字符串");
		if (roleName === COORDINATOR_ROLE) throw stateError("coordinator-protected", "不能修改 coordinator 角色本身（不允许改自己/自换）");
		validateRoleName(roleName);
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			const role = team.roles.find((entry) => entry.role === roleName);
			if (role === undefined) throw stateError("role-not-found", `角色不存在：${roleName}`);
			if (typeof role.current === "string" && role.current !== "") {
				throw stateError("role-occupied", `角色 ${roleName} 已有现任 ${role.current}；vacant 条件绑定失败，不覆盖现任`);
			}
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			await assertSessionExists(sessionId);
			// Same post-await fail-closed re-check as setRole (defensive for vacant claim).
			await hasInFlight({ teamId, teamName: team.name, role: roleName });
			// Explicit conditional re-check after awaits (the locks already serialize
			// all core writers; keep the vacancy condition checked at commit time).
			if (typeof role.current === "string" && role.current !== "") {
				throw stateError("role-occupied", `角色 ${roleName} 已有现任 ${role.current}；vacant 条件绑定失败，不覆盖现任`);
			}
			for (const other of state.teams) {
				for (const otherRole of other.roles) {
					if (otherRole.current !== sessionId) continue;
					if (otherRole.role === COORDINATOR_ROLE) {
						throw stateError("coordinator-seat-conflict", `会话 ${sessionId} 是团队 ${other.name} 的 coordinator，不能再兼任普通角色（多队 coordinator 只可任 coordinator）`);
					}
					throw stateError("ordinary-seat-conflict", `会话 ${sessionId} 已占团队 ${other.name} 的普通角色 ${otherRole.role}（同一时间只能占一个普通席位）`);
				}
			}
			const nowIso = isoNow(now);
			role.current = sessionId;
			role.history.push({ session: sessionId, from: nowIso, until: null });
			if (dutyBinder === null) await writeState(state);
			else {
				const injection = await dutyBinder.bind({ team, role, sessionId, nowIso });
				await dutyBinder.commit(writeState, state, injection, () => hasInFlight({ teamId, teamName: team.name, role: roleName }));
			}
			return clone(team);
		}));
	}

	async function deleteTeam(teamId, caller, callOptions = {}) {
		assertTeamId(teamId);
		assertCaller(caller);
		const confirmFn = callOptions.confirm ?? defaultConfirm;
		// Phase 1: validate under roster lock, then ask for human confirmation
		// outside any lock. Phase 2 re-validates before the destructive write.
		const snapshot = await withRosterLock(async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			assertCoordinator(team, caller);
			await hasInFlight({ teamId, teamName: team.name });
			return { teamId, name: team.name, teamRoot: team.teamRoot, coordinator: caller, team: clone(team), digest: revision(team) };
		});
		if (typeof confirmFn !== "function") throw stateError("confirmation-denied", "删除团队需要人类明确确认（未提供 confirm 钩子）");
		const approved = await confirmFn({
			action: "delete-team", teamId, teamName: snapshot.name, teamRoot: snapshot.teamRoot,
			detail: `删除团队 ${snapshot.name} 的注册（旧 teamRoot 文件不删除）；此操作不可撤销，需要人类明确确认。`,
		});
		if (approved !== true) throw stateError("confirmation-denied", "删除团队需要人类明确确认；已取消，零变更");
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = state.teams.find((entry) => entry.id === teamId);
			if (team === undefined) throw stateError("team-changed", "确认期间团队已被删除；已取消删除，零变更");
			assertCoordinator(team, caller);
			// Any change to the team while the human confirm was open (role added or
			// removed, seat changed, instructions/topology edited, ...) cancels the
			// delete and names the reason; never delete a team the human did not see.
			if (revision(team) !== snapshot.digest) {
				throw stateError("team-changed", `确认期间团队发生变化（${describeTeamChange(snapshot.team, team)}）；已取消删除，零变更`);
			}
			await hasInFlight({ teamId, teamName: team.name });
			state.teams = state.teams.filter((entry) => entry.id !== teamId);
			await writeState(state);
			return { deleted: true, teamId, team: clone(team) };
		}));
	}

	async function resolveRole(teamId, roleName) {
		assertTeamId(teamId);
		const state = readState();
		const team = findTeam(state, teamId);
		return resolveRoleInTeam(team, roleName);
	}

	async function getTeam(teamId) {
		const state = readState();
		const team = state.teams.find((entry) => entry.id === teamId);
		return team === undefined ? null : clone(team);
	}

	async function listTeams() {
		const state = readState();
		return clone(state.teams);
	}

	async function setTeamInstructionsHuman(teamId, text, callOptions = {}) {
		// Human-only entry: never part of the coordinator/model API (`core`),
		// exposed only through `core.human`. Requires an explicit confirm hook.
		assertTeamId(teamId);
		if (typeof text !== "string") throw stateError("invalid-args", "团队指令必须是字符串");
		const confirmFn = callOptions.confirm ?? defaultConfirm;
		const before = await withRosterLock(async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			return {
				teamId, teamName: team.name, oldDigest: revisionOf(team.instructions), newDigest: revisionOf(text),
				oldLength: team.instructions.length, newLength: text.length,
			};
		});
		if (typeof confirmFn !== "function") throw stateError("confirmation-denied", "修改团队指令需要人工确认（未提供 confirm 钩子）");
		const approved = await confirmFn({
			action: "set-team-instructions", ...before,
			detail: "团队指令会注入成员上下文；修改将改变上下文前缀，可能导致缓存 miss。仅人工确认可变更。",
		});
		if (approved !== true) throw stateError("confirmation-denied", "修改团队指令需要人工确认；已取消，零变更");
		return withRosterLock(() => withTeamLock(teamId, async () => {
			const state = readState();
			const team = findTeam(state, teamId);
			if (revisionOf(team.instructions) !== before.oldDigest) throw stateError("team-changed", "确认期间团队指令已被修改");
			team.instructions = text;
			await writeState(state);
			return { team: clone(team), cacheMissWarning: CACHE_MISS_WARNING };
		}));
	}

	function revisionOf(text) {
		// local hash without importing crypto again: state-io.revision is deterministic JSON hash.
		return revision(text);
	}

	const core = {
		createTeam, addRole, removeRole, setRole, setRoleDuty, setContextWatch, clearRole, claimVacantRole, deleteTeam,
		resolveRole, canCommunicate, validateTeamRoot, getTeam, listTeams,
		withTeamLock,
		human: Object.freeze({ setTeamInstructions: setTeamInstructionsHuman }),
	};
	return core;
}

function normalizeLegacyHistoryEntry(entry, where) {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw stateError("invalid-legacy-team", `${where}: history 条目不是对象`);
	if (typeof entry.session !== "string" || entry.session === "") throw stateError("invalid-legacy-team", `${where}: history.session 缺失或非法`);
	const out = { session: entry.session, from: isoFromLegacy(entry.from, `${where}.from`), until: entry.until === null || entry.until === undefined ? null : isoFromLegacy(entry.until, `${where}.until`) };
	if (entry.note !== undefined && entry.note !== null) {
		if (typeof entry.note !== "string") throw stateError("invalid-legacy-team", `${where}: history.note 不是字符串`);
		out.note = entry.note;
	}
	return out;
}

// Seat invariants for normalized legacy data: one ordinary seat per session
// globally; a coordinator may coordinate several teams but never also hold an
// ordinary role. Violations are rejected (fail-closed), never silently kept.
function assertLegacySeats(teams) {
	const seatsBySession = new Map();
	for (const team of teams) {
		for (const role of team.roles) {
			const session = role.current;
			if (typeof session !== "string" || session === "") continue;
			const list = seatsBySession.get(session) ?? [];
			list.push({ team: team.name, role: role.role });
			seatsBySession.set(session, list);
		}
	}
	const fmt = (items) => items.map((item) => `${item.team}/${item.role}`).join("、");
	for (const [session, seats] of seatsBySession) {
		const ordinary = seats.filter((seat) => seat.role !== COORDINATOR_ROLE);
		const coordinator = seats.filter((seat) => seat.role === COORDINATOR_ROLE);
		if (ordinary.length > 1) {
			throw stateError("legacy-seat-conflict", `旧数据冲突：会话 ${session} 同时占多个普通席位（${fmt(ordinary)}）；普通成员同一时间只能占一个 team 的一个 role`);
		}
		if (ordinary.length >= 1 && coordinator.length >= 1) {
			throw stateError("legacy-seat-conflict", `旧数据冲突：会话 ${session} 同时任 coordinator（${fmt(coordinator)}）与普通角色（${fmt(ordinary)}）；coordinator 不能兼任普通角色`);
		}
	}
}

export function normalizeLegacyTeam(raw, options = {}) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw stateError("invalid-legacy-team", "旧 team 记录不是对象");
	if (typeof raw.name !== "string" || !TEAM_NAME_RE.test(raw.name)) throw stateError("invalid-legacy-team", `旧 team name 非法：${JSON.stringify(raw.name)}`);
	const where = `legacy team ${raw.name}`;
	if (typeof raw.workspace !== "string" || raw.workspace.trim() === "" || !path.isAbsolute(raw.workspace)) {
		throw stateError("invalid-legacy-team", `${where}: workspace 缺失或不是绝对路径`);
	}
	let root;
	try {
		root = normalizeTeamRoot(raw.workspace);
	} catch (error) {
		throw stateError("invalid-legacy-team", `${where}: workspace 非法（${error?.message ?? error}）`);
	}
	if (!Array.isArray(raw.roles)) throw stateError("invalid-legacy-team", `${where}: roles 不是数组`);
	const seenRoles = new Set();
	const roles = [];
	for (const role of raw.roles) {
		if (role === null || typeof role !== "object" || Array.isArray(role)) throw stateError("invalid-legacy-team", `${where}: role 记录不是对象`);
		validateRoleName(role.role, { allowCoordinator: true });
		if (seenRoles.has(role.role)) throw stateError("invalid-legacy-team", `${where}: 角色重复 ${role.role}`);
		seenRoles.add(role.role);
		let current = null;
		if (role.current !== null && role.current !== undefined) {
			if (typeof role.current !== "string") throw stateError("invalid-legacy-team", `${where}/${role.role}: current 非法`);
			current = role.current === "" ? null : role.current;
		}
		if (!Array.isArray(role.history)) throw stateError("invalid-legacy-team", `${where}/${role.role}: history 不是数组`);
		const history = role.history.map((entry, i) => normalizeLegacyHistoryEntry(entry, `${where}/${role.role}[${i}]`));
		roles.push({ role: role.role, current, history, duty: "" });
	}
	if (!seenRoles.has(COORDINATOR_ROLE)) throw stateError("invalid-legacy-team", `${where}: 缺少 coordinator 角色（不猜）`);
	const createdAt = isoFromLegacy(raw.createdAt, `${where}.createdAt`);
	const idFor = typeof options.idFor === "function" ? options.idFor : () => randomUUID();
	const id = String(idFor(raw.name));
	if (!TEAM_ID_RE.test(id)) throw stateError("invalid-legacy-team", `${where}: 生成的 id 非法`);
	// Only the active fields are extracted; pending/provisional/rotation*/mode/
	// policy.writer/alerting/leadSessionId/recoveries and all unknown fields are dropped.
	const team = {
		id, name: raw.name, teamRoot: root.path, createdAt,
		topology: { mode: "all" }, contextMode: "compact", instructions: "", roles,
	};
	assertLegacySeats([team]);
	return team;
}

export function normalizeLegacyPolicy(input, options = {}) {
	const policy = input !== null && typeof input === "object" && input.policy !== null && typeof input.policy === "object" && !Array.isArray(input.policy) ? input.policy : input;
	if (policy === null || typeof policy !== "object" || Array.isArray(policy) || !Array.isArray(policy.teams)) {
		throw stateError("invalid-legacy-policy", "旧 policy 缺少 teams 数组（损坏不猜）");
	}
	const teams = [];
	const names = new Set();
	const roots = new Set();
	const ids = new Set();
	for (const raw of policy.teams) {
		const team = normalizeLegacyTeam(raw, options);
		// Step 3c migration hook: map the legacy workspace root to the real team
		// blackboard root BEFORE root-uniqueness is checked, so two teams that
		// shared one legacy workspace (but map to different <workspace>/team/<name>
		// roots) are not falsely rejected. Callers that omit the mapper keep the
		// original "teamRoot = legacy workspace" behavior.
		if (typeof options.teamRootMapper === "function") {
			const mapped = options.teamRootMapper(raw, team.teamRoot);
			if (typeof mapped !== "string" || mapped === "") throw stateError("invalid-legacy-team", `旧团队 ${team.name} 的 teamRoot 映射结果非法`);
			team.teamRoot = normalizeTeamRoot(mapped).path;
		}
		if (ids.has(team.id)) throw stateError("duplicate-team-id", `旧 policy 团队 id 重复：${team.id}（idFor 必须为不同团队生成不同 id）`);
		ids.add(team.id);
		if (names.has(team.name)) throw stateError("invalid-legacy-team", `旧 policy 团队名重复：${team.name}`);
		names.add(team.name);
		let key;
		try {
			key = normalizeTeamRoot(team.teamRoot).key;
		} catch (error) {
			throw stateError("invalid-legacy-team", `旧团队 ${team.name} teamRoot 非法：${error?.message ?? error}`);
		}
		if (roots.has(key)) throw stateError("duplicate-team-root", `旧 policy 团队共享同一 teamRoot：${team.teamRoot}`);
		roots.add(key);
		teams.push(team);
	}
	assertLegacySeats(teams);
	return { schema: TEAM_STORE_SCHEMA, teams };
}

/**
 * Step 3c: validate a candidate v2 team store with the same strict shape rules
 * used when reading teams-v2.json (role names/duplicates, strict ISO fields,
 * current non-whitespace, topology/contextMode/contextWatch, duty, ...). Used
 * by the one-time migration BEFORE writing; nothing is written on failure.
 */
export function assertTeamStateShape(doc) {
	return assertStateShape(doc);
}
