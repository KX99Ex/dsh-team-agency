// 0.10.2 Step 3c — one-time legacy policy.json -> teams-v2.json migration tests.
// Real temp files only; legacy policy.json is written by the test fixture and
// must stay byte-identical (it is read-only for the migration).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createV2Runtime } from "../lib/v2/plugin.js";
import { migrateLegacyTeams } from "../lib/v2/migrate.js";
import { normalizeTeamRoot, TEAM_STORE_SCHEMA } from "../lib/v2/team-core.js";
import { runRosterGet, formatRosterGet } from "../lib/v2/roster.js";
import { runTaskAction } from "../lib/v2/task-tools.js";
import { runHandoffAction } from "../lib/v2/handoff-tools.js";
import { tasksV2FilePath } from "../lib/v2/task-store.js";
import { handoffDir } from "../lib/v2/handoff-store.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2mig-"));
let dirSeq = 0;
function dir(name) { const p = path.join(ROOT, `${name}-${++dirSeq}`); fs.mkdirSync(p, { recursive: true }); return p; }

const COORD1 = "s-mig-coord-1", W1 = "s-mig-worker-1", COORD2 = "s-mig-coord-2", W2 = "s-mig-worker-2";
function makeAgent(id) {
	return {
		id, status: "idle",
		session: { id, header: { id, cwd: ROOT, agentPreset: "standard", createdAt: 1_700_000_000_000 } },
		followups: [], steers: [],
		followup(message) { this.followups.push(message); },
		steer(message) { this.steers.push(message); },
	};
}
function makeHost() {
	const live = new Map();
	const agents = { get: (id) => live.get(id) };
	const sessionQuery = {
		async listSessions() {
			return [...live.keys()].map((id) => ({ header: { id, createdAt: 1_700_000_000_000, cwd: ROOT, agentPreset: "standard", origin: null, parentSession: null, delegationDepth: 0 }, live: true, persisted: true }));
		},
		async observeSession(id) {
			const agent = live.get(id);
			if (agent === undefined) { const error = new Error(`session "${id}" not found`); error.name = "SessionPersistenceNotFoundError"; throw error; }
			return { header: agent.session.header, projections: { values: { agentPreset: "standard" } }, [Symbol.dispose]() {} };
		},
	};
	return { live, agents, sessionQuery };
}
function makeRuntime(host, home, extra = {}) {
	return createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: () => undefined },
		home, now: () => 1_800_000_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
		...extra,
	});
}

const LEGACY_ROLE_HISTORY_OLD = 1700000000000;
function legacyFixture(wsLanyi, wsShuangli) {
	return {
		schema: "dsh-team-agency/policy",
		savedAt: 1_790_000_000_000,
		foldedAt: 1_790_000_000_000,
		policy: {
			receiveMode: "pairs",
			trustedSenders: ["s-trusted-old"],
			blockedSenders: ["s-blocked-old"],
			blocks: [{ pair: ["a", "b"], until: 1 }],
			rememberTargets: ["s-remember-old"],
			pairs: [{ a: "s-a", b: "s-b" }],
			watchdogs: [{ target: "s-watch-old" }],
			autoWatchdog: true,
			sections: { old: true },
			pendingCreates: [{ name: "pending-team", workspace: path.join(ROOT, "pending-ws"), roles: [] }],
			teams: [
				{
					name: "lanyi-test", workspace: wsLanyi, createdAt: 1_793_076_726_726,
					policy: { writer: "coordinator" }, mode: "agent-team", leadSessionId: "s-old-lead", alerting: { quietMinutes: 5 },
					rotationBackup: { session: "s-old-backup" }, rotationBackups: ["b1"],
					roles: [
						{ role: "coordinator", current: COORD1, history: [{ session: COORD1, from: 1_793_076_726_726, until: null }], pending: null, provisional: null, rotationAt: 1, rotationStatus: "idle", recoveries: [] },
						{ role: "worker", current: W1, history: [{ session: "s-mig-old-worker", from: LEGACY_ROLE_HISTORY_OLD, until: 1_798_169_381_285 }, { session: W1, from: 1_798_169_381_285, until: null }], pending: { session: "s-pending-should-be-dropped" }, provisional: { session: "s-provisional-should-be-dropped" }, rotationAt: 1, rotationStatus: "idle", recoveries: [{ old: true }] },
						{ role: "qa", current: null, history: [], pending: { session: "s-pending-qa" }, provisional: { session: "s-prov-qa" }, rotationAt: 1, rotationStatus: "idle", recoveries: [] },
					],
				},
				{
					name: "shuangli", workspace: wsShuangli, createdAt: 1_798_798_391_197,
					policy: { writer: "coordinator" }, mode: "sessions", leadSessionId: "s-old-lead-2", alerting: { quietMinutes: 9 },
					rotationBackup: null, rotationBackups: [],
					roles: [
						{ role: "coordinator", current: COORD2, history: [{ session: COORD2, from: 1_798_798_391_197, until: null }], pending: null, provisional: null },
						{ role: "lushi-1", current: W2, history: [{ session: W2, from: 1_798_798_391_197, until: null }], pending: { session: "s-pending-2" }, provisional: null },
					],
				},
				// legacy pending/provisional top-level entries are ignored; a stale team with no active seats is still a team record
			],
		},
	};
}

const wsLanyi = dir("ws-lanyi");
const wsShuangli = dir("ws-shuangli");
const oldTeamDirL = path.join(wsLanyi, "team", "lanyi-test");
const oldTeamDirS = path.join(wsShuangli, "team", "shuangli");
fs.mkdirSync(oldTeamDirL, { recursive: true });
fs.mkdirSync(oldTeamDirS, { recursive: true });
const legacyL = path.join(oldTeamDirL, "tasks.md");
const legacyRosterL = path.join(oldTeamDirL, "roster.md");
const legacyDecisionsL = path.join(oldTeamDirL, "decisions.md");
const legacyHandoffL = path.join(oldTeamDirL, "handoff-old-20261225.md");
fs.writeFileSync(legacyL, "- t-99 open legacy sentinel\n");
fs.writeFileSync(legacyRosterL, "# legacy roster sentinel\n");
fs.writeFileSync(legacyDecisionsL, "# legacy decisions sentinel\n");
fs.writeFileSync(legacyHandoffL, "# legacy handoff sentinel\n");
const legacyS = path.join(oldTeamDirS, "tasks.md");
fs.writeFileSync(legacyS, "- t-77 legacy shuangli sentinel\n");

// ---------------------------------------------------------------------------
// 1) first start auto-migrates two active teams (read-only policy, expected teamRoot)
// ---------------------------------------------------------------------------
const home = dir("mig-home");
const policyFile = path.join(home, "policy.json");
const policyBytes = Buffer.from(JSON.stringify(legacyFixture(wsLanyi, wsShuangli), null, 2) + "\n", "utf8");
fs.writeFileSync(policyFile, policyBytes);
const host = makeHost();
for (const id of [COORD1, W1, COORD2, W2]) host.live.set(id, makeAgent(id));
const rt = makeRuntime(host, home);
const teams = await rt.core.listTeams();
const l = teams.find((t) => t.name === "lanyi-test");
const s = teams.find((t) => t.name === "shuangli");
const expectedRootL = normalizeTeamRoot(oldTeamDirL).path;
const expectedRootS = normalizeTeamRoot(oldTeamDirS).path;
const rawTeamsV2 = fs.readFileSync(path.join(home, "teams-v2.json"), "utf8");
const parsedV2 = JSON.parse(rawTeamsV2);
check("v2-migrate-first-start: teams-v2.json 不存在且旧 policy.json 存在 → createV2Runtime 首次启动自动只读迁移（rt.migration.migrated=true, teamCount=2）；抽取现役 lanyi-test/shuangli：name、roles(role/current/history，pending/provisional/recoveries/rotation 字段丢弃；qa vacant 保留)、teamRoot=<旧 workspace>/team/<name>（lanyi-test=…/team/lanyi-test，shuangli=…/team/shuangli；从旧数据计算不写死）、coordinator 现任、topology all、contextMode compact（不开启预警，无 contextWatch 字段）、instructions 空、duty 空、createdAt ISO、id 非空",
	l !== undefined && s !== undefined && rt.migration?.migrated === true && rt.migration?.teamCount === 2 && rt.migration?.teams?.length === 2
		&& teams.length === 2 && parsedV2.schema === TEAM_STORE_SCHEMA && parsedV2.teams.length === 2
		&& l.teamRoot === expectedRootL && s.teamRoot === expectedRootS && l.teamRoot.endsWith(path.join("team", "lanyi-test")) && s.teamRoot.endsWith(path.join("team", "shuangli"))
		&& l.topology.mode === "all" && s.topology.mode === "all" && l.contextMode === "compact" && s.contextMode === "compact" && !("contextWatch" in l) && !("contextWatch" in s)
		&& l.instructions === "" && s.instructions === "" && l.roles.find((r) => r.role === "coordinator").current === COORD1 && s.roles.find((r) => r.role === "coordinator").current === COORD2
		&& l.roles.find((r) => r.role === "worker").current === W1 && l.roles.find((r) => r.role === "worker").history.length === 2
		&& l.roles.find((r) => r.role === "worker").history[0].from === new Date(LEGACY_ROLE_HISTORY_OLD).toISOString() && l.roles.find((r) => r.role === "worker").history[1].until === null
		&& l.roles.find((r) => r.role === "qa").current === null && s.roles.find((r) => r.role === "lushi-1").current === W2
		&& l.roles.every((r) => r.duty === "" && JSON.stringify(Object.keys(r).sort()) === JSON.stringify(["current", "duty", "history", "role"])) && s.roles.every((r) => r.duty === "")
		&& typeof l.id === "string" && l.id.length > 0 && l.id !== s.id && l.createdAt === new Date(1_793_076_726_726).toISOString()
		&& !rawTeamsV2.includes("pending") && !rawTeamsV2.includes("provisional") && !rawTeamsV2.includes("rotationBackup") && !rawTeamsV2.includes("rotationBackups")
		&& !rawTeamsV2.includes("trustedSenders") && !rawTeamsV2.includes("pairs") && !rawTeamsV2.includes("pending-team") && !rawTeamsV2.includes("s-pending-should-be-dropped") && !rawTeamsV2.includes("s-provisional-should-be-dropped")
		&& !rawTeamsV2.includes("alerting") && !rawTeamsV2.includes("leadSessionId") && !rawTeamsV2.includes("agent-team"));
check("v2-migrate-readonly-policy: 迁移后旧 policy.json 字节完全不变（只读），旧 tasks.md/roster.md/decisions.md/handoff-*.md 字节完全不变且未被删除；未生成任何旧版 lifecycle/forensics 文件",
	fs.readFileSync(policyFile).equals(policyBytes)
		&& fs.readFileSync(legacyL, "utf8") === "- t-99 open legacy sentinel\n" && fs.readFileSync(legacyRosterL, "utf8") === "# legacy roster sentinel\n"
		&& fs.readFileSync(legacyDecisionsL, "utf8") === "# legacy decisions sentinel\n" && fs.readFileSync(legacyHandoffL, "utf8") === "# legacy handoff sentinel\n"
		&& fs.readFileSync(legacyS, "utf8") === "- t-77 legacy shuangli sentinel\n"
		&& !fs.existsSync(path.join(home, "lifecycle.json")) && !fs.existsSync(path.join(home, "forensics")) && !fs.existsSync(path.join(home, "legacy-import.json")));

// ---------------------------------------------------------------------------
// 2) already-initialized: never overwrite / never re-migrate; existing store wins; legacy not read
// ---------------------------------------------------------------------------
const bytesV2Before = fs.readFileSync(path.join(home, "teams-v2.json"));
const rt2 = makeRuntime(host, home);
const teams2 = await rt2.core.listTeams();
check("v2-migrate-idempotent-no-overwrite: teams-v2.json 已存在 → 再次启动不迁移不覆盖（migration.migrated=false / reason=already-initialized），teams-v2 字节不变、仍两队、id 不变",
	rt2.migration?.migrated === false && rt2.migration?.reason === "already-initialized" && fs.readFileSync(path.join(home, "teams-v2.json")).equals(bytesV2Before)
		&& teams2.length === 2 && teams2.find((t) => t.name === "lanyi-test").id === l.id);
// existing teams-v2 + corrupt legacy policy: legacy is NOT read when teams-v2 exists.
const home2 = dir("mig-existing-home");
fs.copyFileSync(path.join(home, "teams-v2.json"), path.join(home2, "teams-v2.json"));
fs.writeFileSync(path.join(home2, "policy.json"), "{ this is not json");
const corruptOldBytes = fs.readFileSync(path.join(home2, "policy.json"));
const rtExisting = makeRuntime(host, home2);
const existingTeams = await rtExisting.core.listTeams();
check("v2-migrate-existing-legacy-ignored: teams-v2.json 已存在时根本不读旧 policy.json（旧文件损坏也不影响启动/读取）；不覆盖已有数据",
	rtExisting.migration?.migrated === false && rtExisting.migration?.reason === "already-initialized" && existingTeams.length === 2 && fs.readFileSync(path.join(home2, "policy.json")).equals(corruptOldBytes));

// ---------------------------------------------------------------------------
// 3) empty legacy teams -> empty init; missing policy -> no file; corrupt teams-v2 -> fail-closed
// ---------------------------------------------------------------------------
const homeEmpty = dir("mig-empty-home");
fs.writeFileSync(path.join(homeEmpty, "policy.json"), JSON.stringify({ policy: { teams: [], pendingCreates: [{ name: "pending-only", workspace: dir("pending-ws") }], pairs: [{ a: "x", b: "y" }] } }));
const rtEmpty = makeRuntime(host, homeEmpty);
const emptyTeams = await rtEmpty.core.listTeams();
check("v2-migrate-empty-init: 旧 policy 存在但无现役 teams（只有 pendingCreates）→ 空初始化 teams-v2.json（teams=[]，migrated=true, teamCount=0，pending 丢弃），之后 roster/tasks 见空名册",
	rtEmpty.migration?.migrated === true && rtEmpty.migration?.teamCount === 0 && emptyTeams.length === 0
		&& fs.existsSync(path.join(homeEmpty, "teams-v2.json")) && JSON.parse(fs.readFileSync(path.join(homeEmpty, "teams-v2.json"), "utf8")).teams.length === 0);
const homeNone = dir("mig-none-home");
const rtNone = makeRuntime(host, homeNone);
const noneTeams = await rtNone.core.listTeams();
check("v2-migrate-missing-policy: 旧 policy.json 缺失且 teams-v2.json 缺失 → 空初始化（不写文件；migration.migrated=false / reason=no-legacy-policy，listTeams=[]）",
	rtNone.migration?.migrated === false && rtNone.migration?.reason === "no-legacy-policy" && noneTeams.length === 0 && !fs.existsSync(path.join(homeNone, "teams-v2.json")));
const homeCorruptV2 = dir("mig-corrupt-v2");
fs.writeFileSync(path.join(homeCorruptV2, "teams-v2.json"), "{ corrupt v2 store");
fs.writeFileSync(path.join(homeCorruptV2, "policy.json"), policyBytes);
const rtCorruptV2 = makeRuntime(host, homeCorruptV2);
let corruptV2Code = "resolved";
try { await rtCorruptV2.core.listTeams(); } catch (error) { corruptV2Code = error?.code; }
check("v2-migrate-corrupt-v2-failclosed: teams-v2.json 已存在但损坏 → 不覆盖不重新迁移（旧 policy 不读）；listTeams 报 store-corrupt；损坏文件字节不变",
	rtCorruptV2.migration?.migrated === false && rtCorruptV2.migration?.reason === "already-initialized" && corruptV2Code === "store-corrupt"
		&& fs.readFileSync(path.join(homeCorruptV2, "teams-v2.json"), "utf8") === "{ corrupt v2 store" && fs.readFileSync(path.join(homeCorruptV2, "policy.json")).equals(policyBytes));

// ---------------------------------------------------------------------------
// 4) corrupt legacy policy -> fail closed, no partial teams-v2 written
// ---------------------------------------------------------------------------
const homeBadPolicy = dir("mig-bad-policy");
const badPolicy = path.join(homeBadPolicy, "policy.json");
fs.writeFileSync(badPolicy, "{ not valid json");
let badPolicyThrew = null;
try { makeRuntime(host, homeBadPolicy); } catch (error) { badPolicyThrew = error?.code ?? "error"; }
const homeBadTeam = dir("mig-bad-team");
const badTeamPolicy = path.join(homeBadTeam, "policy.json");
fs.writeFileSync(badTeamPolicy, JSON.stringify({ policy: { teams: [{ name: "broken-team", workspace: dir("broken-ws"), createdAt: 1, roles: [{ role: "worker", current: "s-x", history: [] }] }] } }));
let badTeamThrew = null;
try { makeRuntime(host, homeBadTeam); } catch (error) { badTeamThrew = error?.code ?? "error"; }
check("v2-migrate-corrupt-policy-failclosed: 旧 policy.json 非法 JSON → createV2Runtime 抛 invalid-legacy-policy 且不写 teams-v2.json；旧 policy 结构损坏（缺 coordinator）→ 抛 invalid-legacy-team 且不写 teams-v2.json；两处旧文件均保持原字节",
	badPolicyThrew === "invalid-legacy-policy" && !fs.existsSync(path.join(homeBadPolicy, "teams-v2.json")) && fs.readFileSync(badPolicy, "utf8") === "{ not valid json"
		&& badTeamThrew === "invalid-legacy-team" && !fs.existsSync(path.join(homeBadTeam, "teams-v2.json")) && fs.readFileSync(badTeamPolicy, "utf8").includes("broken-team"));

// ---------------------------------------------------------------------------
// 5) after migration: roster/tasks/handoff work on migrated teams; new t-1/h-1 (no legacy high-water)
// ---------------------------------------------------------------------------
const roster = await runRosterGet({ core: rt.core, args: { team: "lanyi-test" }, caller: COORD1 });
const rosterText = formatRosterGet(roster);
const taskEnv = { core: rt.core, taskStore: rt.taskStore, delivery: rt.delivery, agents: host.agents, sessionQuery: host.sessionQuery };
const started = await runTaskAction({ ...taskEnv, args: { action: "start", team: "lanyi-test", role: "worker", brief: "migrated task" }, caller: COORD1 });
const workerAgent = host.live.get(W1);
const taskFile = tasksV2FilePath(l.teamRoot);
const agcContent = ["## Changed", "c", "## Verified", "v", "## Not verified", "n", "## Open questions", "o", "## Repository", "r", "## Next action", "a"].join("\n");
const handoff = await runHandoffAction({ core: rt.core, handoffStore: rt.handoffStore, taskStore: rt.taskStore, delivery: rt.delivery, args: { action: "submit", team: "lanyi-test", role: "worker", content: agcContent }, caller: W1 });
check("v2-migrate-post-roster-tasks: 迁移后 roster get（coordinator 可读）含 lanyi-test/角色/现任/职责空；task.start 成功：新 tasks-v2.jsonl 落盘于迁移后 teamRoot，任务号从 t-1 起（不接旧 tasks.md 的 t-99 高水位）、投递 worker 成功；handoff.submit 成功生成新目录/新文件且编号从 h-1 起（不接旧 handoff 高水位）；旧 tasks.md/handoff-*.md 仍字节不变",
	roster.ok === true && rosterText.includes("lanyi-test") && rosterText.includes("coordinator") && rosterText.includes(W1)
		&& started.ok === true && started.task?.taskId === "t-1" && started.status === "open" && workerAgent.followups.length === 1
		&& fs.existsSync(taskFile) && fs.readFileSync(taskFile, "utf8").includes('"type":"start"') && fs.readFileSync(legacyL, "utf8") === "- t-99 open legacy sentinel\n"
		&& handoff.ok === true && handoff.handoffId === "h-1" && fs.existsSync(handoffDir(l.teamRoot))
		&& fs.readFileSync(legacyHandoffL, "utf8") === "# legacy handoff sentinel\n" && fs.readFileSync(legacyS, "utf8") === "- t-77 legacy shuangli sentinel\n"
		&& !fs.existsSync(path.join(oldTeamDirL, "tasks-v2.jsonl.lock")));

// direct migrateLegacyTeams export/idFor determinism
{
	const homeDirect = dir("mig-direct-home");
	fs.writeFileSync(path.join(homeDirect, "policy.json"), policyBytes);
	const result = migrateLegacyTeams({ home: homeDirect, idFor: (name) => `mig-${name}` });
	const doc = JSON.parse(fs.readFileSync(path.join(homeDirect, "teams-v2.json"), "utf8"));
	check("v2-migrate-export-idFor: 直接调用 migrateLegacyTeams 支持 idFor 确定性 id（mig-lanyi-test / mig-shuangli），teamRoot 仍由旧 workspace 计算；返回 migrated/teamCount/teams",
		result.migrated === true && result.teamCount === 2 && doc.teams[0].id === "mig-lanyi-test" && doc.teams[1].id === "mig-shuangli"
			&& doc.teams.find((t) => t.name === "lanyi-test").teamRoot === expectedRootL);
}

// ---------------------------------------------------------------------------
// 6) review fix: two teams sharing one legacy workspace map to distinct teamRoots
// ---------------------------------------------------------------------------
{
	const sharedWs = dir("shared-ws");
	const homeShared = dir("mig-shared-home");
	const mkTeam = (name, coord, worker) => ({
		name, workspace: sharedWs, createdAt: 1_790_000_000_000,
		roles: [
			{ role: "coordinator", current: coord, history: [{ session: coord, from: 1_790_000_000_000, until: null }] },
			{ role: "worker", current: worker, history: [{ session: worker, from: 1_790_000_000_000, until: null }] },
		],
	});
	const sharedPolicy = {
		policy: {
			pairs: [{ a: "x", b: "y" }],
			teams: [mkTeam("qa", "s-shared-coord-a", "s-shared-w-a"), mkTeam("qb", "s-shared-coord-b", "s-shared-w-b")],
		},
	};
	const sharedPolicyBytes = Buffer.from(JSON.stringify(sharedPolicy, null, 2) + "\n", "utf8");
	fs.writeFileSync(path.join(homeShared, "policy.json"), sharedPolicyBytes);
	let rtShared = null;
	let sharedErr = null;
	try { rtShared = makeRuntime(host, homeShared); } catch (error) { sharedErr = error?.code ?? String(error); }
	const sharedTeams = rtShared === null ? [] : await rtShared.core.listTeams();
	const qa = sharedTeams.find((t) => t.name === "qa");
	const qb = sharedTeams.find((t) => t.name === "qb");
	const expectedQa = normalizeTeamRoot(path.join(sharedWs, "team", "qa")).path;
	const expectedQb = normalizeTeamRoot(path.join(sharedWs, "team", "qb")).path;
	check("v2-migrate-shared-workspace: 两队共享同一旧 workspace（映射前同根）→ 按最终映射 <workspace>/team/<name> 去重：qa/qb 均迁移成功（migrated=true,teamCount=2），teamRoot 分别 …/team/qa 与 …/team/qb 且互异；core.listTeams 可读；旧 policy 字节不变",
		sharedErr === null && rtShared !== null && rtShared.migration?.migrated === true && rtShared.migration?.teamCount === 2
			&& qa !== undefined && qb !== undefined && qa.teamRoot === expectedQa && qb.teamRoot === expectedQb && qa.teamRoot !== qb.teamRoot
			&& qa.teamRoot.endsWith(path.join("team", "qa")) && qb.teamRoot.endsWith(path.join("team", "qb"))
			&& fs.readFileSync(path.join(homeShared, "policy.json")).equals(sharedPolicyBytes));
}

// ---------------------------------------------------------------------------
// 7) review fix: invalid legacy current/history/coordinator must not write a
//    half-valid (poisoned) teams-v2.json; the next start retries and rejects the
//    same way with invalid-legacy-* rather than store-corrupt.
// ---------------------------------------------------------------------------
{
	const validCoord = (session) => ({ role: "coordinator", current: session, history: [{ session, from: 1, until: null }] });
	const mkPolicy = (ws, roles) => ({ policy: { teams: [{ name: "badteam", workspace: ws, createdAt: 1, roles }] } });
	const cases = [
		["whitespace-current", (ws) => mkPolicy(ws, [validCoord("s-c"), { role: "worker", current: "   ", history: [{ session: "   ", from: 1, until: null }] }])],
		["current-history-empty", (ws) => mkPolicy(ws, [validCoord("s-c"), { role: "worker", current: "s-w", history: [] }])],
		["open-session-mismatch", (ws) => mkPolicy(ws, [validCoord("s-c"), { role: "worker", current: "s-w", history: [{ session: "s-other", from: 1, until: null }] }])],
		["coordinator-vacant", (ws) => mkPolicy(ws, [{ role: "coordinator", current: null, history: [] }, { role: "worker", current: "s-w", history: [{ session: "s-w", from: 1, until: null }] }])],
		["vacant-with-open-history", (ws) => mkPolicy(ws, [validCoord("s-c"), { role: "worker", current: null, history: [{ session: "s-old", from: 1, until: null }] }])],
		["multiple-open-history", (ws) => mkPolicy(ws, [validCoord("s-c"), { role: "worker", current: "s-w", history: [{ session: "s-old", from: 1, until: null }, { session: "s-w", from: 2, until: null }] }])],
	];
	const results = [];
	for (const [label, build] of cases) {
		const homeBad = dir(`mig-bad-${label}`);
		const ws = dir(`ws-bad-${label}`);
		const policyPath = path.join(homeBad, "policy.json");
		const bytes = Buffer.from(JSON.stringify(build(ws), null, 2) + "\n", "utf8");
		fs.writeFileSync(policyPath, bytes);
		let first = null;
		let second = null;
		try { makeRuntime(host, homeBad); first = "no-error"; } catch (error) { first = error?.code ?? "error"; }
		const noFileAfterFirst = !fs.existsSync(path.join(homeBad, "teams-v2.json"));
		try { makeRuntime(host, homeBad); second = "no-error"; } catch (error) { second = error?.code ?? "error"; }
		results.push({
			ok: first === "invalid-legacy-team" && second === "invalid-legacy-team" && noFileAfterFirst
				&& !fs.existsSync(path.join(homeBad, "teams-v2.json")) && fs.readFileSync(policyPath).equals(bytes),
			label, first, second, noFileAfterFirst,
		});
	}
	// duplicate team names in the legacy policy must also fail closed with no file
	const homeDup = dir("mig-bad-duplicate-name");
	const wsDup = dir("ws-bad-duplicate-name");
	const dupPolicy = { policy: { teams: [mkPolicy(wsDup, [validCoord("s-c1")]).policy.teams[0], { ...mkPolicy(wsDup, [validCoord("s-c2")]).policy.teams[0] }] } };
	fs.writeFileSync(path.join(homeDup, "policy.json"), JSON.stringify(dupPolicy));
	let dupFirst = null;
	try { makeRuntime(host, homeDup); dupFirst = "no-error"; } catch (error) { dupFirst = error?.code ?? "error"; }
	check("v2-migrate-invalid-consistency-failclosed: 非法旧数据一律 invalid-legacy-team 且零写（不产 teams-v2.json，下次启动仍报 invalid-legacy-team 而非 store-corrupt，旧 policy 字节不变）——current 纯空白、current 有值但 history=[]、开档 session 与 current 不符、coordinator 空缺、vacant 却有未关闭 history、多个未关闭 history；旧 policy 重复队名同样 fail-closed 不写",
		results.every((entry) => entry.ok) && dupFirst === "invalid-legacy-team" && !fs.existsSync(path.join(homeDup, "teams-v2.json")));
}

// ---------------------------------------------------------------------------
// 8) review fix: concurrent migration publishes with atomic no-replace; the
//    first publisher's teams-v2 bytes and team ids are never overwritten.
// ---------------------------------------------------------------------------
{
	const wsRace = dir("collision-ws");
	const homeRace = dir("mig-collision-home");
	const raceCoord = "s-race-coord", raceWorker = "s-race-worker";
	const raceFixture = {
		policy: {
			pairs: [{ a: "s-a", b: "s-b" }],
			teams: [{
				name: "raceteam", workspace: wsRace, createdAt: 1_790_000_000_000,
				roles: [
					{ role: "coordinator", current: raceCoord, history: [{ session: raceCoord, from: 1_790_000_000_000, until: null }] },
					{ role: "worker", current: raceWorker, history: [{ session: raceWorker, from: 1_790_000_000_000, until: null }] },
				],
			}],
		},
	};
	const racePolicyBytes = Buffer.from(JSON.stringify(raceFixture, null, 2) + "\n", "utf8");
	fs.writeFileSync(path.join(homeRace, "policy.json"), racePolicyBytes);
	const raceTarget = path.join(homeRace, "teams-v2.json");
	let bRuntime = null, bBytes = null, bId = null, hookCalls = 0, hookSawNoTarget = false;
	// A writes/fsyncs/closes its temp file, passes its own exists check, then
	// pauses at the publish boundary; B (a real runtime) migrates the same home
	// to completion; A resumes and must not overwrite B.
	const resultA = migrateLegacyTeams({
		home: homeRace,
		beforePublish: ({ target }) => {
			hookCalls += 1;
			hookSawNoTarget = !fs.existsSync(target);
			bRuntime = makeRuntime(host, homeRace);
			bBytes = fs.readFileSync(target);
			bId = JSON.parse(bBytes.toString()).teams[0].id;
		},
	});
	const afterBytes = fs.readFileSync(raceTarget);
	const tmpLeftovers = fs.readdirSync(homeRace).filter((name) => name.startsWith("teams-v2.json.tmp-"));
	const bTeams = bRuntime === null ? [] : await bRuntime.core.listTeams();
	check("v2-migrate-concurrent-no-replace: A 写完 fsync/close 并通过 exists 检查后、发布前暂停；B 真实 createV2Runtime 同 home 完成迁移 → A 放行后以 hard-link no-replace 发布遇 EEXIST：A 返回 migrated=false/reason=already-initialized，不覆盖 B 的 teams-v2（字节不变、team id 仍 B 的 UUID）；B runtime core.listTeams 读到该 id；A 临时文件已清理；旧 policy 字节不变",
		hookCalls === 1 && hookSawNoTarget === true && bRuntime !== null && bBytes !== null && bId !== null
			&& resultA.migrated === false && resultA.reason === "already-initialized"
			&& afterBytes.equals(bBytes) && JSON.parse(afterBytes.toString()).teams[0].id === bId
			&& bTeams.length === 1 && bTeams[0].id === bId && tmpLeftovers.length === 0
			&& fs.readFileSync(path.join(homeRace, "policy.json")).equals(racePolicyBytes));
}

const failed = checks.filter((entry) => !entry.ok);
for (const entry of failed) console.log(`FAIL: ${entry.label}`);
console.log(`V2 MIGRATION TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
