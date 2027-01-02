// 0.10.2 Step 3c — one-time legacy teams migration (0.10.1 policy.json -> v2 teams-v2.json).
//
// Trigger: ONLY when teams-v2.json does not exist AND the legacy
// $DSH_HOME/team-agency/policy.json exists. The legacy file is opened
// read-only and never modified. If teams-v2.json already exists (even if it is
// corrupt — the v2 store fails closed on its own) the legacy file is not read
// and nothing is rewritten.
//
// Extraction (via the step-1 normalizeLegacyPolicy): active teams only — name,
// roles (role/current/history; role-level pending/provisional/recoveries/
// rotation fields and team-level rotationBackups/mode/leadSessionId/alerting
// are dropped), createdAt, teamRoot. The legacy `workspace` field is the parent
// workspace; the team blackboard root that 0.10.1 actually used is
// `<workspace>/team/<name>` (e.g. D:\DSH_Workspace\team\lanyi-test), so the
// migration maps teamRoot to that path. topology={mode:"all"},
// contextMode="compact" (old teams had no context preference; watermarks stay
// off), instructions="", duty="". Compact teams carry no contextWatch under
// the v2 schema; a handoff-alert team's normalized default is {70,"all"}
// (normalizeContextWatch).
//
// A valid legacy policy with no active teams initializes teams-v2.json with an
// empty teams array. A missing legacy policy leaves teams-v2.json absent
// (empty v2 initialization). A corrupt legacy policy fails closed: no
// teams-v2.json is written and the error is raised.
//
// The write is synchronous + atomic (temp file in the same directory, single
// full write, fsync, close, rename) so createV2Runtime can perform the
// one-time migration before the team core reads anything. Before rename the
// target is re-checked: if another start created it meanwhile, the temp file
// is discarded and the existing store is never overwritten.
//
// Old tasks.md / decisions.md / roster.md / handoff-*.md files are never
// read, written or deleted here; new v2 tasks-v2.jsonl / handoff/ start at
// t-1 / h-1 (no legacy high-water marks are consulted).

import path from "node:path";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { stateError } from "../state-io.js";
import { normalizeLegacyPolicy, normalizeTeamRoot, TEAM_STORE_SCHEMA, TEAMS_V2_FILENAME } from "./team-core.js";

export const LEGACY_POLICY_FILENAME = "policy.json";

function atomicWriteJsonSync(file, value) {
	mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	const buf = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
	let fd;
	try {
		fd = openSync(tmp, "wx", 0o600);
		let offset = 0;
		while (offset < buf.length) {
			const written = writeSync(fd, buf, offset, buf.length - offset);
			if (!Number.isInteger(written) || written <= 0) throw stateError("short-write", "迁移写入 teams-v2.json 短写，未覆盖原文件");
			offset += written;
		}
		if (offset !== buf.length) throw stateError("short-write", "迁移写入 teams-v2.json 未写满，未覆盖原文件");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (existsSync(file)) {
			// Another start initialized the store while we were preparing: never overwrite it.
			try { unlinkSync(tmp); } catch { /* ignore */ }
			return false;
		}
		renameSync(tmp, file);
		return true;
	} catch (error) {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* ignore */ }
		}
		try { unlinkSync(tmp); } catch { /* ignore */ }
		throw error;
	}
}

/**
 * Perform the one-time legacy policy -> teams-v2 migration when required.
 * @param {{home?: string, dataFile?: string, idFor?: (name: string) => string}} options
 * @returns {{migrated: boolean, reason: string, teamsV2File: string, policyFile: string, teamCount?: number, teams?: Array<{name:string, teamRoot:string}>}}
 */
export function migrateLegacyTeams(options = {}) {
	const home = options.home;
	if (typeof home !== "string" || home.trim() === "") throw stateError("invalid-args", "migrateLegacyTeams 需要 home 目录");
	const policyFile = path.join(home, LEGACY_POLICY_FILENAME);
	const target = typeof options.dataFile === "string" && options.dataFile !== "" ? options.dataFile : path.join(home, TEAMS_V2_FILENAME);
	if (existsSync(target)) return { migrated: false, reason: "already-initialized", teamsV2File: target, policyFile };
	if (!existsSync(policyFile)) return { migrated: false, reason: "no-legacy-policy", teamsV2File: target, policyFile };
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(policyFile, "utf8"));
	} catch (error) {
		throw stateError("invalid-legacy-policy", `旧 policy.json 损坏，拒绝迁移（不写入 teams-v2.json）：${error?.message ?? error}`);
	}
	const normalized = normalizeLegacyPolicy(parsed, typeof options.idFor === "function" ? { idFor: options.idFor } : {});
	// Legacy `workspace` is the parent workspace; the real team blackboard root is <workspace>/team/<name>.
	const teams = normalized.teams.map((team) => {
		let mapped;
		try {
			mapped = normalizeTeamRoot(path.join(team.teamRoot, "team", team.name));
		} catch (error) {
			throw stateError("invalid-legacy-team", `旧团队 ${team.name} 的 workspace 无法映射 teamRoot：${error?.message ?? error}`);
		}
		return { ...team, teamRoot: mapped.path };
	});
	const seenRoots = new Map();
	for (const team of teams) {
		const key = normalizeTeamRoot(team.teamRoot).key;
		if (seenRoots.has(key)) throw stateError("duplicate-team-root", `迁移后 teamRoot 重复：${team.teamRoot}（${seenRoots.get(key)} 与 ${team.name}）`);
		seenRoots.set(key, team.name);
	}
	const doc = { schema: TEAM_STORE_SCHEMA, teams };
	const written = atomicWriteJsonSync(target, doc);
	if (!written) return { migrated: false, reason: "already-initialized", teamsV2File: target, policyFile };
	return {
		migrated: true, reason: "migrated", teamsV2File: target, policyFile, teamCount: teams.length,
		teams: teams.map((team) => ({ name: team.name, teamRoot: team.teamRoot })),
	};
}
