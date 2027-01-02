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
// The write is synchronous + atomic: temp file in the same directory, single
// full write loop, fsync, close, then a no-replace hard link (linkSync) to the
// target (same filesystem). link() fails with EEXIST if another start has
// published a teams-v2.json in the meantime, so a concurrent migration can
// never overwrite the winner's bytes/team ids; the loser discards its temp file
// and reports already-initialized. There is no exists-check-to-rename window.
//
// Old tasks.md / decisions.md / roster.md / handoff-*.md files are never
// read, written or deleted here; new v2 tasks-v2.jsonl / handoff/ start at
// t-1 / h-1 (no legacy high-water marks are consulted).

import path from "node:path";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { stateError } from "../state-io.js";
import { normalizeLegacyPolicy, normalizeTeamRoot, assertTeamStateShape, TEAM_STORE_SCHEMA, TEAMS_V2_FILENAME } from "./team-core.js";

export const LEGACY_POLICY_FILENAME = "policy.json";

function atomicWriteJsonSync(file, value, hooks = {}) {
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
		// Test seam: runs after our final existence check and before the atomic
		// no-replace publish (another runtime may complete its migration here).
		if (typeof hooks.beforePublish === "function") hooks.beforePublish({ tmp, target: file });
		// Atomic no-replace publish: hard-linking the fully written + fsynced temp
		// file to the target fails with EEXIST if another start published first.
		// rename() would silently overwrite that winner; link() never does. The
		// loser discards its temp file and reports already-initialized.
		try {
			linkSync(tmp, file);
		} catch (error) {
			if (error?.code === "EEXIST") {
				try { unlinkSync(tmp); } catch { /* ignore */ }
				return false;
			}
			throw error;
		}
		try { unlinkSync(tmp); } catch { /* target already holds the same inode/content */ }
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
 * @param {{home?: string, dataFile?: string, idFor?: (name: string) => string, beforePublish?: (info: {tmp: string, target: string}) => void}} options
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
	// Legacy `workspace` is the parent workspace; the real team blackboard root
	// is <workspace>/team/<name>. The mapper runs inside normalizeLegacyPolicy
	// BEFORE root-uniqueness, so teams sharing a legacy workspace but mapping to
	// distinct <workspace>/team/<name> roots are accepted; a genuine mapped-root
	// collision still fails closed (duplicate-team-root) before anything is written.
	let normalized;
	try {
		normalized = normalizeLegacyPolicy(parsed, {
			...(typeof options.idFor === "function" ? { idFor: options.idFor } : {}),
			teamRootMapper: (rawTeam, workspaceRoot) => path.join(workspaceRoot, "team", rawTeam.name),
		});
	} catch (error) {
		if (typeof error?.code === "string" && (error.code.startsWith("invalid-legacy") || error.code === "duplicate-team-root" || error.code === "duplicate-team-id" || error.code === "legacy-seat-conflict")) throw error;
		throw stateError("invalid-legacy-team", `旧 policy 无法迁移：${error?.message ?? error}`);
	}
	const teams = normalized.teams;
	// Pre-write consistency: the candidate must satisfy the real v2 invariants
	// (a corrupt output must never be written — a poisoned teams-v2.json would
	// make every later start fail with store-corrupt instead of retrying).
	// 1) every team must have a non-vacant coordinator (otherwise nobody can
	//    ever manage it);
	// 2) current/history must agree: an incumbent has exactly one open history
	//    entry whose session equals current; a vacant role has no open entry;
	//    whitespace-only / untrimmed session ids are rejected.
	for (const team of teams) {
		const coordinator = team.roles.find((role) => role.role === "coordinator");
		if (coordinator === undefined || typeof coordinator.current !== "string" || coordinator.current.trim() === "" || coordinator.current !== coordinator.current.trim()) {
			throw stateError("invalid-legacy-team", `旧团队 ${team.name} 的 coordinator 没有合法现任（空缺）；拒绝迁移，未写入任何文件`);
		}
		for (const role of team.roles) {
			const open = role.history.filter((entry) => entry.until === null);
			if (role.current === null) {
				if (open.length > 0) throw stateError("invalid-legacy-team", `旧团队 ${team.name}/${role.role} 无现任但 history 仍有未关闭条目；拒绝迁移，未写入任何文件`);
				continue;
			}
			if (typeof role.current !== "string" || role.current.trim() === "" || role.current !== role.current.trim()) {
				throw stateError("invalid-legacy-team", `旧团队 ${team.name}/${role.role} 的 current 非法（空白或非字符串）；拒绝迁移，未写入任何文件`);
			}
			if (open.length !== 1 || open[0].session !== role.current) {
				throw stateError("invalid-legacy-team", `旧团队 ${team.name}/${role.role} 的现任与 history 开档不一致（需恰有一条 session=current 且 until=null）；拒绝迁移，未写入任何文件`);
			}
		}
	}
	const doc = { schema: TEAM_STORE_SCHEMA, teams };
	try {
		assertTeamStateShape(doc);
	} catch (error) {
		throw stateError("invalid-legacy-team", `旧 policy 迁移产出未通过 v2 严格校验，拒绝写入：${error?.message ?? error}`);
	}
	const written = atomicWriteJsonSync(target, doc, typeof options.beforePublish === "function" ? { beforePublish: options.beforePublish } : {});
	if (!written) return { migrated: false, reason: "already-initialized", teamsV2File: target, policyFile };
	return {
		migrated: true, reason: "migrated", teamsV2File: target, policyFile, teamCount: teams.length,
		teams: teams.map((team) => ({ name: team.name, teamRoot: team.teamRoot })),
	};
}
