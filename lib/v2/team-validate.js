// 0.10.2 team structure validation helpers (extracted from team-core to keep
// the per-file size within the v2 44 KiB budget; behavior unchanged).

import path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { stateError } from "../state-io.js";

export const TEAM_NAME_RE = /^[a-z0-9-]{1,64}$/u;
export const ROLE_FORBIDDEN_RE = /[\s*\\/:,;|"'<>?]/u;
export const CONTROL_RE = /[\u0000-\u001f\u007f]/u;
export const WINDOWS_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
export const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const COORDINATOR_ROLE = "coordinator";
const CONTEXT_MODES = Object.freeze(["compact", "handoff-alert"]);

// Strict ISO-8601 timestamp with a mandatory timezone: YYYY-MM-DDTHH:mm:ss(.fraction)?(Z|±HH:MM).
// Date.parse alone accepts loose strings such as "1/1/2099" or timezone-less
// values; persisted timestamps must use the full canonical form.
const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export function isStrictIsoTimestamp(value) {
	return typeof value === "string" && STRICT_ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

export function validateTeamName(name) {
	if (typeof name !== "string" || !TEAM_NAME_RE.test(name)) {
		throw stateError("invalid-team-name", "team name 必须是 [a-z0-9-]+（1–64 字符）");
	}
	return name;
}

export function validateRoleName(roleName, { allowCoordinator = false } = {}) {
	if (typeof roleName !== "string" || roleName.length === 0 || roleName.length > 64) {
		throw stateError("invalid-role-name", "roleName 必须是非空字符串（1–64 字符）");
	}
	if (CONTROL_RE.test(roleName) || ROLE_FORBIDDEN_RE.test(roleName)) {
		throw stateError("invalid-role-name", `roleName 不能包含空白、*、地址分隔符或控制字符：${JSON.stringify(roleName)}`);
	}
	if (!allowCoordinator && roleName.toLowerCase() === COORDINATOR_ROLE) {
		throw stateError("reserved-role", "coordinator 是保留角色名，不能通过 addRole/setRole/clearRole 修改");
	}
	return roleName;
}

export function normalizeRoleDuty(duty) {
	if (typeof duty !== "string") throw stateError("invalid-duty", "role duty 必须是字符串（可为空字符串）");
	return duty.trim();
}

export function normalizeTeamRoot(teamRoot) {
	if (typeof teamRoot !== "string" || teamRoot.length === 0 || teamRoot.trim() !== teamRoot || teamRoot.includes("\0")) {
		throw stateError("invalid-team-root", "teamRoot 必须是非空绝对路径字符串（不含首尾空白/NUL）");
	}
	if (!path.isAbsolute(teamRoot)) throw stateError("invalid-team-root", `teamRoot 必须是绝对路径：${teamRoot}`);
	const resolved = path.resolve(teamRoot);
	const parsed = path.parse(resolved);
	if (resolved === parsed.root) throw stateError("invalid-team-root", "teamRoot 不能是文件系统根目录");
	if (process.platform === "win32") {
		const lower = resolved.toLowerCase();
		const rootLower = parsed.root.toLowerCase();
		const rest = lower.slice(rootLower.length);
		if (/[<>:"|?*]/u.test(rest)) throw stateError("invalid-team-root", "teamRoot 含有 Windows 非法路径字符");
		for (const segment of rest.split(/[\\/]+/u).filter(Boolean)) {
			if (/[. ]$/u.test(segment)) throw stateError("invalid-team-root", `teamRoot 路径段不能以点或空格结尾：${segment}`);
			if (WINDOWS_DEVICE_RE.test(segment)) throw stateError("invalid-team-root", `teamRoot 含有保留设备名：${segment}`);
		}
	}
	// Resolve the nearest existing ancestor with native realpath, then append the
	// still-missing tail segments lexically. This gives not-yet-created paths one
	// canonical identity through junctions/symlinks (alias/future == real/future
	// when alias -> real), so uniqueness holds before and after mkdir.
	let canonical = resolved;
	let cursor = resolved;
	const missingTail = [];
	for (;;) {
		try {
			const real = realpathSync.native(cursor);
			const stat = statSync(real);
			if (!stat.isDirectory()) throw stateError("invalid-team-root", `teamRoot 已存在但不是目录：${teamRoot}`);
			canonical = missingTail.length === 0 ? real : path.join(real, ...missingTail.slice().reverse());
			break;
		} catch (error) {
			if (error?.code === "invalid-team-root") throw error;
			if (error?.code === "ENOENT" && cursor !== parsed.root) {
				const parent = path.dirname(cursor);
				if (parent === cursor) throw stateError("invalid-team-root", `无法解析 teamRoot 的最近已存在祖先：${teamRoot}`);
				missingTail.push(path.basename(cursor));
				cursor = parent;
				continue;
			}
			if (error?.code === "ENOENT") throw stateError("invalid-team-root", `无法解析 teamRoot（${teamRoot}）：根目录不存在`);
			throw stateError("invalid-team-root", `无法校验 teamRoot（${teamRoot}）：${error?.message ?? error}`);
		}
	}
	const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
	return { path: canonical, key };
}

export function normalizeTopology(topology) {
	if (topology === undefined || topology === null) return { mode: "all" };
	if (typeof topology !== "object" || Array.isArray(topology)) throw stateError("invalid-topology", "topology 必须是对象");
	if (topology.mode === "all") return { mode: "all" };
	if (topology.mode !== "custom") throw stateError("invalid-topology", "topology.mode 只支持 all 或 custom");
	if (!Array.isArray(topology.edges)) throw stateError("invalid-topology", "custom topology 必须提供 edges 数组");
	const edges = [];
	const seen = new Set();
	for (const edge of topology.edges) {
		if (edge === null || typeof edge !== "object" || Array.isArray(edge)) throw stateError("invalid-topology", "custom edge 必须是 {from,to}");
		validateRoleName(edge.from, { allowCoordinator: true });
		validateRoleName(edge.to, { allowCoordinator: true });
		const key = `${edge.from}\u0000${edge.to}`;
		if (seen.has(key)) continue;
		seen.add(key);
		edges.push({ from: edge.from, to: edge.to });
	}
	return { mode: "custom", edges };
}

export function normalizeContextMode(contextMode) {
	if (contextMode === undefined || contextMode === null || contextMode === "") return "compact";
	if (!CONTEXT_MODES.includes(contextMode)) throw stateError("invalid-context-mode", "contextMode 只支持 compact 或 handoff-alert");
	return contextMode;
}

export function normalizeContextWatch(contextWatch, contextMode) {
	if (contextMode !== "handoff-alert") {
		if (contextWatch === undefined || contextWatch === null) return undefined;
		throw stateError("invalid-context-watch", "contextWatch 仅用于 handoff-alert 模式");
	}
	// handoff-alert teams always carry a normalized contextWatch: omitted fields
	// default to thresholdPercent=70 and roles="all" (all incumbent non-coordinator
	// roles). Old handoff-alert team records without contextWatch normalize to
	// this default on read.
	if (contextWatch === undefined || contextWatch === null) return { thresholdPercent: 70, roles: "all" };
	if (typeof contextWatch !== "object" || Array.isArray(contextWatch)) throw stateError("invalid-context-watch", "contextWatch 必须是对象");
	for (const key of Object.keys(contextWatch)) {
		if (key !== "thresholdPercent" && key !== "roles") throw stateError("invalid-context-watch", `contextWatch 不接受字段：${key}`);
	}
	const thresholdPercent = contextWatch.thresholdPercent === undefined || contextWatch.thresholdPercent === null ? 70 : contextWatch.thresholdPercent;
	if (!Number.isInteger(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent >= 100) {
		throw stateError("invalid-context-watch", "contextWatch.thresholdPercent 必须是 1–99 的整数百分比（默认 70）");
	}
	let roles;
	const rawRoles = contextWatch.roles === undefined || contextWatch.roles === null ? "all" : contextWatch.roles;
	if (rawRoles === "all") {
		roles = "all";
	} else if (Array.isArray(rawRoles) && rawRoles.length > 0) {
		// Array entries are ordinary role names only: never "all" (that is the
		// top-level sentinel meaning "all incumbent non-coordinator roles") and
		// never coordinator (contextWatch only alerts/replaces non-coordinators;
		// coordinator reaching the watermark is alerted, never replaced).
		const seen = new Set();
		roles = [];
		for (const role of rawRoles) {
			if (typeof role === "string" && role.toLowerCase() === "all") {
				throw stateError("invalid-context-watch", "contextWatch.roles 数组不能包含 \"all\"（\"all\" 仅作顶层哨兵，表示所有非 coordinator 成员）");
			}
			const validated = validateRoleName(role);
			if (seen.has(validated)) continue;
			seen.add(validated);
			roles.push(validated);
		}
	} else {
		throw stateError("invalid-context-watch", "contextWatch.roles 必须是 \"all\" 或非空角色名数组（可省略 = 所有非 coordinator 现任角色）");
	}
	return { thresholdPercent, roles };
}
