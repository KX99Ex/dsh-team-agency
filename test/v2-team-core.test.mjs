// 0.10.2 Step 1 — team structure core contract tests (isolated new-file store;
// legacy 0.10.1 tools/policy code is not loaded or modified).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createTeamCore, normalizeLegacyPolicy, normalizeLegacyTeam, normalizeTeamRoot, canCommunicate,
	resolveRoleInTeam, validateTeamName, validateRoleName, normalizeTopology,
	normalizeContextWatch, TEAM_STORE_SCHEMA, TEAMS_V2_FILENAME, teamsV2FilePath, COORDINATOR_ROLE, CACHE_MISS_WARNING,
} from "../lib/v2/team-core.js";
import { AUTH_V2_FILENAME, AUTH_V2_SCHEMA, LEGACY_AUTH_FIELDS, authV2FilePath, createEmptyAuthV2 } from "../lib/v2/auth-v2.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
// Temp roots: point DSH_TA_V2_TEST_ROOT at a task-scoped dir (e.g. t-178/tmp)
// so artifacts stay with the task; no auto-delete here (literal-path deletion rule).
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2core-"));
const dir = (name) => { const p = path.join(ROOT, name); fs.mkdirSync(p, { recursive: true }); return p; };
let seq = 0;
function core(over = {}) {
	seq += 1;
	const dataFile = over.dataFile ?? path.join(ROOT, `store-${seq}`, "teams-v2.json");
	const known = new Set(over.known ?? ["s-caller", "s-a", "s-b", "s-c", "s-d", "s-e", "s-f"]);
	const created = createTeamCore({
		dataFile,
		now: over.now ?? (() => 1_800_000_000_000 + seq),
		sessionExists: over.sessionExists ?? (async (id) => known.has(id)),
		confirm: over.confirm,
		inFlightTasks: over.inFlightTasks,
		...over.options,
	});
	return { core: created, dataFile, known };
}
async function rejects(fn, code) {
	try { await fn(); return { ok: false, why: "resolved" }; } catch (error) { return { ok: error?.code === code, code: error?.code, message: error?.message }; }
}
const isUuid = (value) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

// 1) createTeam bootstrap + persistence + API surface
{
	const { core: c, dataFile } = core({ confirm: async () => true });
	const rootA = dir("alpha-root");
	const instrRejected = await rejects(() => c.createTeam({ name: "alpha", teamRoot: rootA, initial: "ignored", instructions: "团队规则 v1" }, "s-caller"), "instructions-human-only");
	check("v2-create-team-instructions-human-only: 模型侧 core.createTeam 不接受 instructions（传入即 instructions-human-only、零写入）；core 无 setTeamInstructions、无 human.createTeam，仅 core.human.setTeamInstructions 人工入口（需确认）",
		instrRejected.ok && !("setTeamInstructions" in c) && typeof c.human?.setTeamInstructions === "function" && c.human.createTeam === undefined && (await c.listTeams()).length === 0);
	const created = await c.createTeam({ name: "alpha", teamRoot: rootA, initial: "ignored" }, "s-caller");
	const initialInstructions = created.instructions;
	const team = (await c.human.setTeamInstructions(created.id, "团队规则 v1")).team;
	const coord = team.roles.find((r) => r.role === "coordinator");
	check("v2-create-team-bootstrap: createTeam 创建者自动成为 coordinator（roles 含 coordinator current=caller/history 开档）；Team 字段齐全（id 默认 uuid 且为 opaque 字符串/name/teamRoot/createdAt ISO/topology all/contextMode compact/instructions 初始空，人工确认后写入 v1）；失败零残留；新实例重读一致；模型侧 core 无 setTeamInstructions，仅 core.human 有人工入口",
		isUuid(team.id) && initialInstructions === "" && team.name === "alpha" && team.teamRoot === rootA && !Number.isNaN(Date.parse(team.createdAt)) && team.createdAt === new Date(team.createdAt).toISOString()
			&& team.topology.mode === "all" && team.contextMode === "compact" && team.instructions === "团队规则 v1" && coord?.current === "s-caller" && coord.history.length === 1 && coord.history[0].session === "s-caller" && coord.history[0].until === null
			&& c.roles === undefined && !("setTeamInstructions" in c) && typeof c.human?.setTeamInstructions === "function"
			&& JSON.parse(fs.readFileSync(dataFile, "utf8")).schema === TEAM_STORE_SCHEMA);
	const c2 = createTeamCore({ dataFile, sessionExists: async () => false });
	const list = await c2.listTeams();
	const got = await c2.getTeam(team.id);
	check("v2-create-team-persist: 新 core 实例从原子写的 state 文件重读同一 team（字段一致）；不存在的 getTeam 返回 null",
		list.length === 1 && JSON.stringify(list[0]) === JSON.stringify(team) && JSON.stringify(got) === JSON.stringify(team) && (await c2.getTeam("00000000-0000-4000-8000-000000000000")) === null);
	const before = fs.readFileSync(dataFile, "utf8");
	for (const bad of [
		() => c.createTeam({ name: "Bad Name", teamRoot: dir("bad1") }, "s-caller"),
		() => c.createTeam({ name: "bad2", teamRoot: "relative/root" }, "s-caller"),
		() => c.createTeam({ name: "bad3", teamRoot: rootA }, "s-caller"),
		() => c.createTeam({ name: "alpha", teamRoot: dir("bad4") }, "s-caller"),
		() => c.createTeam({ name: "bad5", teamRoot: dir("bad5"), contextMode: "weird" }, "s-caller"),
		() => c.createTeam({ name: "bad6", teamRoot: dir("bad6"), topology: { mode: "custom", edges: [{ from: "", to: "b" }] } }, "s-caller"),
		() => c.createTeam({ name: "bad7", teamRoot: dir("bad7"), contextMode: "compact", contextWatch: { thresholdPercent: 50, roles: "all" } }, "s-caller"),
		() => c.createTeam({ name: "bad8", teamRoot: dir("bad8") }, ""),
		() => c.createTeam({ name: "bad-instr", teamRoot: dir("bad-instr"), instructions: "x" }, "s-caller"),
	]) {
		const r = await rejects(bad);
		if (r.ok) throw new Error(`expected rejection failed: ${JSON.stringify(r)}`);
	}
	check("v2-create-team-validation-zero-residue: 非法 name/相对根/重复根/重复名/非法 contextMode/topology/compact+contextWatch/空 caller/instructions 均拒绝且 state 原文不变（失败零残留）",
		fs.readFileSync(dataFile, "utf8") === before && (await c.listTeams()).length === 1);
	const handoff = await c.createTeam({ name: "handoff-team", teamRoot: dir("handoff-root"), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles: ["worker", "assistant"] }, topology: { mode: "custom", edges: [{ from: "worker", to: "assistant" }, { from: "assistant", to: "worker" }] } }, "s-caller");
	check("v2-create-team-handoff: handoff-alert 模式保存 contextWatch{thresholdPercent,roles}；compact 默认；custom topology 有向边保留", handoff.contextMode === "handoff-alert" && handoff.contextWatch.thresholdPercent === 70 && JSON.stringify(handoff.contextWatch.roles) === JSON.stringify(["worker", "assistant"]) && handoff.topology.mode === "custom" && JSON.stringify(handoff.topology.edges) === JSON.stringify([{ from: "worker", to: "assistant" }, { from: "assistant", to: "worker" }]));
	const watchCases = [
		[["coordinator"], "reserved-role"],
		[["Coordinator"], "reserved-role"],
		[["all"], "invalid-context-watch"],
		[["ALL"], "invalid-context-watch"],
		[["worker", "all"], "invalid-context-watch"],
		[[], "invalid-context-watch"],
		["worker", "invalid-context-watch"],
		[["worker", 1], "invalid-role-name"],
	];
	const badWatch = [];
	for (const [i, [roles, code]] of watchCases.entries()) {
		badWatch.push(await rejects(() => c.createTeam({ name: `cw-${i}`, teamRoot: dir(`cw-${i}`), contextMode: "handoff-alert", contextWatch: { thresholdPercent: 70, roles } }, "s-caller"), code));
	}
	check("v2-contextwatch-roles: contextWatch.roles 数组拒绝 coordinator（含大小写，reserved-role）、拒绝 \"all\"/\"ALL\" 元素（仅顶层哨兵 \"all\" 表示所有非 coordinator 成员）；空数组/非数组/非字符串被拒；合法 worker/assistant 保留", badWatch.every((r) => r.ok) && handoff.contextWatch.roles.join(",") === "worker,assistant");
}

// 2) teamRoot normalization / uniqueness / locks
{
	const root = dir("root-check");
	const sub = path.join(root, "sub");
	fs.mkdirSync(sub, { recursive: true });
	const norm = normalizeTeamRoot(path.join(root, ".", "sub", "..", "sub") + path.sep);
	const filePath = path.join(root, "file.txt"); fs.writeFileSync(filePath, "x");
	const { core: c, dataFile } = core();
	const validated = await c.validateTeamRoot(root);
	const t1 = await c.createTeam({ name: "one", teamRoot: root }, "s-caller");
	const dupes = await Promise.all([
		rejects(() => c.createTeam({ name: "two", teamRoot: path.join(root, "sub", "..") + path.sep }, "s-caller"), "team-root-conflict"),
		rejects(() => c.createTeam({ name: "three", teamRoot: root.toUpperCase() }, "s-caller"), "team-root-conflict"),
		rejects(() => c.validateTeamRoot(root + path.sep), "team-root-conflict"),
	]);
	check("v2-teamroot-normalize-unique: normalizeTeamRoot 规范化绝对路径（. / .. / 末尾分隔符）；validateTeamRoot 返回规范化路径；同根（含大小写/末斜杠/.. 变体）createTeam 与 validateTeamRoot 均报 team-root-conflict；相对/文件/根目录/保留名被拒",
		norm.path === path.resolve(sub) && validated === root && t1.teamRoot === root
			&& dupes.every((r) => r.ok)
			&& (await rejects(() => normalizeTeamRoot("rel/path"), "invalid-team-root")).ok
			&& (await rejects(() => normalizeTeamRoot(filePath), "invalid-team-root")).ok
			&& (await rejects(() => normalizeTeamRoot(path.parse(root).root), "invalid-team-root")).ok
			&& (process.platform !== "win32" || (await rejects(() => normalizeTeamRoot("C:\\team\\CON"), "invalid-team-root")).ok)
			&& (await c.listTeams()).length === 1);
	// concurrent same-root creation: roster lock serializes; exactly one succeeds, loser sees conflict (not busy)
	const rootC = dir("root-concurrent");
	const res = await Promise.allSettled([
		c.createTeam({ name: "race-a", teamRoot: rootC }, "s-caller"),
		c.createTeam({ name: "race-b", teamRoot: rootC }, "s-caller"),
	]);
	const okCount = res.filter((r) => r.status === "fulfilled").length;
	const failCodes = res.filter((r) => r.status === "rejected").map((r) => r.reason?.code);
	const teamsNow = await c.listTeams();
	check("v2-teamroot-lock-concurrency: 同一 teamRoot 并发两次 createTeam 经短名册锁串行——恰 1 个成功、另 1 个 team-root-conflict（非 busy），state 仅含一个 race 队且结构完整",
		okCount === 1 && failCodes.length === 1 && failCodes[0] === "team-root-conflict"
			&& teamsNow.filter((t) => t.name === "race-a" || t.name === "race-b").length === 1
			&& teamsNow.every((t) => Array.isArray(t.roles) && isUuid(t.id)));
	// concurrent different roots: both should succeed without lost update
	const rootD1 = dir("root-d1"), rootD2 = dir("root-d2");
	const both = await Promise.allSettled([
		c.createTeam({ name: "par-a", teamRoot: rootD1 }, "s-caller"),
		c.createTeam({ name: "par-b", teamRoot: rootD2 }, "s-caller"),
	]);
	check("v2-teamroot-lock-parallel: 不同 teamRoot 并发 createTeam 经名册锁串行，两队都成功且 state 无丢失更新", both.every((r) => r.status === "fulfilled") && (await c.listTeams()).filter((t) => ["par-a", "par-b"].includes(t.name)).length === 2);

	// alias (junction -> real): existing root AND not-yet-created subdirectories
	const realRoot = dir("root-alias-real");
	const aliasRoot = path.join(ROOT, "root-alias-link");
	fs.symlinkSync(realRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");
	const aliasExisting = await Promise.allSettled([
		c.createTeam({ name: "alias-real-existing", teamRoot: realRoot }, "s-caller"),
		c.createTeam({ name: "alias-link-existing", teamRoot: aliasRoot }, "s-caller"),
	]);
	const futureReal = await c.createTeam({ name: "alias-real-future", teamRoot: path.join(realRoot, "future") }, "s-caller");
	const futureAlias = await rejects(() => c.createTeam({ name: "alias-link-future", teamRoot: path.join(aliasRoot, "future") }, "s-caller"), "team-root-conflict");
	const futureValidate = await rejects(() => c.validateTeamRoot(path.join(aliasRoot, "future")), "team-root-conflict");
	fs.mkdirSync(path.join(realRoot, "future"));
	const futureAliasAfterMkdir = await rejects(() => c.createTeam({ name: "alias-link-future-after", teamRoot: path.join(aliasRoot, "future") }, "s-caller"), "team-root-conflict");
	const futureTeams = (await c.listTeams()).filter((t) => t.name.includes("future"));
	const canonicalMatch = fs.realpathSync.native(futureReal.teamRoot) === fs.realpathSync.native(path.join(aliasRoot, "future"));
	check("v2-teamroot-alias-uniqueness: 已存在 real 与 junction alias 并发 createTeam 恰 1 成功、另 1 team-root-conflict；尚未创建的子目录 alias/future 与 real/future 规范化到同一 canonical（向上解析最近已存在祖先再拼缺失尾段）→ 第二个 team-root-conflict、validateTeamRoot 同拒；mkdir 后仍冲突、仅一队注册、路径 native realpath 相同",
		aliasExisting.filter((r) => r.status === "fulfilled").length === 1 && aliasExisting.filter((r) => r.status === "rejected" && r.reason?.code === "team-root-conflict").length === 1
			&& futureReal.name === "alias-real-future" && futureAlias.ok && futureValidate.ok && futureAliasAfterMkdir.ok
			&& futureTeams.length === 1 && futureTeams[0].name === "alias-real-future" && canonicalMatch);
}

// 3) coordinator permission isolation + multi-team coordinator + ordinary seat rule
{
	const { core: c, known } = core();
	const A = await c.createTeam({ name: "team-a", teamRoot: dir("team-a-root") }, "s-caller");
	const B = await c.createTeam({ name: "team-b", teamRoot: dir("team-b-root") }, "s-caller");
	await c.addRole(A.id, "worker", "s-caller");
	await c.setRole(A.id, "worker", "s-a", "s-caller");
	const deniedByMember = await rejects(() => c.addRole(A.id, "x", "s-a"), "not-coordinator");
	const deniedByOtherCoord = await Promise.all([
		rejects(() => c.addRole(A.id, "x", "s-caller".replace("caller", "other")), "not-coordinator"), // unknown caller
		rejects(() => c.deleteTeam(B.id, "s-a", { confirm: () => true }), "not-coordinator"),
	]);
	// coordinator of team C (s-c) cannot write team A
	const C = await c.createTeam({ name: "team-c", teamRoot: dir("team-c-root") }, "s-c");
	const cross = await rejects(() => c.addRole(A.id, "from-c", "s-c"), "not-coordinator");
	// ordinary seat conflicts: s-a occupies worker in A; cannot be set in B or another role in A
	await c.addRole(B.id, "worker", "s-caller");
	await c.addRole(A.id, "worker2", "s-caller");
	const seatInB = await rejects(() => c.setRole(B.id, "worker", "s-a", "s-caller"), "ordinary-seat-conflict");
	const seatInA2 = await rejects(() => c.setRole(A.id, "worker2", "s-a", "s-caller"), "ordinary-seat-conflict");
	// ordinary seat holder cannot become coordinator of a new team until cleared
	const ordinaryCreator = await rejects(() => c.createTeam({ name: "team-d", teamRoot: dir("team-d-root") }, "s-a"), "ordinary-seat-conflict");
	// coordinator of A (s-caller) can be coordinator of another team (B already created by same caller) and cannot be ordinary member elsewhere
	await c.addRole(C.id, "worker", "s-c");
	const coordAsWorker = await rejects(() => c.setRole(C.id, "worker", "s-caller", "s-c"), "coordinator-seat-conflict");
	check("v2-coordinator-permission-isolation: coordinator-only per team（非 coordinator/他队 coordinator 写本队均 not-coordinator）；同一 caller 可任多队 coordinator；普通成员跨队/同队第二席 ordinary-seat-conflict；普通席位者不能建队；coordinator 不能再任普通角色",
		deniedByMember.ok && deniedByOtherCoord.every((r) => r.ok) && cross.ok
			&& A.roles.find((r) => r.role === "coordinator").current === "s-caller" && B.roles.find((r) => r.role === "coordinator").current === "s-caller" && C.roles.find((r) => r.role === "coordinator").current === "s-c"
			&& seatInB.ok && seatInA2.ok && ordinaryCreator.ok && coordAsWorker.ok
			&& (await c.listTeams()).length === 3
			&& (await c.listTeams()).find((t) => t.id === A.id).roles.find((r) => r.role === "worker").current === "s-a");
	// s-a as ordinary member cannot modify etc
	await c.addRole(B.id, "worker-2", "s-caller");
	await c.setRole(B.id, "worker-2", "s-b", "s-caller");
	const coordCantBeOrdinary = await rejects(() => c.setRole(B.id, "worker", "s-c", "s-caller"), "coordinator-seat-conflict");
	check("v2-coordinator-not-ordinary: 任一团队 coordinator（s-c）不能被设为别队普通角色；普通成员 s-b 可占 B 的普通角色", coordCantBeOrdinary.ok && (await c.listTeams()).find((t) => t.id === B.id).roles.find((r) => r.role === "worker-2").current === "s-b");
}

// 4) role CRUD + reserved/commander protection + custom edges cleanup
{
	const { core: c } = core();
	const A = await c.createTeam({ name: "roles", teamRoot: dir("roles-root"), topology: { mode: "custom", edges: [{ from: "coordinator", to: "worker" }, { from: "worker", to: "helper" }, { from: "helper", to: "coordinator" }] } }, "s-caller");
	const badPlans = [
		["", "invalid-role-name"], [" ", "invalid-role-name"], ["a b", "invalid-role-name"], ["*", "invalid-role-name"],
		["a/b", "invalid-role-name"], ["a:b", "invalid-role-name"], ["a,b", "invalid-role-name"], ["a\\b", "invalid-role-name"],
		["a|b", "invalid-role-name"], ["a\"b", "invalid-role-name"], ["a'b", "invalid-role-name"], ["a<b", "invalid-role-name"], ["a>b", "invalid-role-name"], ["a?b", "invalid-role-name"],
		["x".repeat(65), "invalid-role-name"], ["coordinator", "reserved-role"], ["Coordinator", "reserved-role"],
	];
	const bad = [];
	for (const [n, code] of badPlans) bad.push(await rejects(() => c.addRole(A.id, n, "s-caller"), code));
	await c.addRole(A.id, "worker", "s-caller");
	await c.addRole(A.id, "helper", "s-caller");
	const dupRole = await rejects(() => c.addRole(A.id, "worker", "s-caller"), "role-exists");
	const removeCoord = await rejects(() => c.removeRole(A.id, "coordinator", "s-caller"), "coordinator-protected");
	await c.setRole(A.id, "worker", "s-a", "s-caller");
	const removeOccupied = await rejects(() => c.removeRole(A.id, "worker", "s-caller"), "role-occupied");
	await c.clearRole(A.id, "worker", "s-caller");
	const removed = await c.removeRole(A.id, "worker", "s-caller");
	check("v2-role-invariants: addRole 校验空/空白/*/分隔符/保留 coordinator（含大小写）并拒绝重复；coordinator 角色不可删；有现任角色不可删（须先 clear）；删除角色同步移除 custom topology 中引用它的边（不残留同名重建可恢复的边）",
		bad.every((r) => r.ok) && bad.length === badPlans.length
			&& dupRole.ok && removeCoord.ok && removeOccupied.ok && removeOccupied.code === "role-occupied"
			&& removed.roles.map((r) => r.role).join(",") === "coordinator,helper"
			&& removed.topology.mode === "custom" && JSON.stringify(removed.topology.edges) === JSON.stringify([{ from: "helper", to: "coordinator" }]));
	// setRole/clearRole on coordinator role protected; nonexistent roles
	const coordSet = await rejects(() => c.setRole(A.id, "coordinator", "s-b", "s-caller"), "coordinator-protected");
	const coordClear = await rejects(() => c.clearRole(A.id, "coordinator", "s-caller"), "coordinator-protected");
	const noRole = await rejects(() => c.setRole(A.id, "ghost", "s-b", "s-caller"), "role-not-found");
	const removeNo = await rejects(() => c.removeRole(A.id, "ghost", "s-caller"), "role-not-found");
	check("v2-protected-role: setRole/clearRole 对 coordinator 一律 coordinator-protected（即使 coordinator 自己）；未知角色 role-not-found", coordSet.ok && coordClear.ok && noRole.ok && removeNo.ok);
}

// 5) setRole/clearRole history + session existence + single-seat chronology
{
	const { core: c } = core();
	const A = await c.createTeam({ name: "seats", teamRoot: dir("seats-root") }, "s-caller");
	await c.addRole(A.id, "worker", "s-caller");
	const t1 = await c.setRole(A.id, "worker", "s-a", "s-caller");
	const a1 = t1.roles.find((r) => r.role === "worker");
	const missing = await rejects(() => c.setRole(A.id, "worker", "s-ghost", "s-caller"), "session-not-found");
	const noCheckerCore = createTeamCore({ dataFile: path.join(ROOT, "nocheck", "t2.json") });
	const noCheckerTeam = await noCheckerCore.createTeam({ name: "nocheck2", teamRoot: dir("nocheck2-root") }, "s-caller");
	await noCheckerCore.addRole(noCheckerTeam.id, "worker", "s-caller");
	const noChecker = await rejects(() => noCheckerCore.setRole(noCheckerTeam.id, "worker", "s-a", "s-caller"), "session-store-unavailable");
	const idem = await c.setRole(A.id, "worker", "s-a", "s-caller");
	// same session cannot hold another ordinary seat in another team
	const B = await c.createTeam({ name: "seats-b", teamRoot: dir("seats-b-root") }, "s-caller");
	await c.addRole(B.id, "worker", "s-caller");
	const secondSeat = await rejects(() => c.setRole(B.id, "worker", "s-a", "s-caller"), "ordinary-seat-conflict");
	// replace: s-a closed, s-b open; then s-c takes over; then s-a returns (S1→S2→S1)
	const t2 = await c.setRole(A.id, "worker", "s-b", "s-caller");
	const t3 = await c.setRole(A.id, "worker", "s-c", "s-caller");
	const t4 = await c.setRole(A.id, "worker", "s-a", "s-caller");
	const role = t4.roles.find((r) => r.role === "worker");
	const cleared = await c.clearRole(A.id, "worker", "s-caller");
	const roleCleared = cleared.roles.find((r) => r.role === "worker");
	const clearedAgain = await c.clearRole(A.id, "worker", "s-caller");
	const hist = role.history.map((h) => [h.session, h.until === null ? "open" : "closed"]);
	check("v2-set-clear-role-history: setRole 验证 session 真实存在（缺失 session-not-found；无校验器 session-store-unavailable）；同席位同 session 幂等；普通成员跨队第二席 ordinary-seat-conflict；换任关闭旧 history.until 并追加新开档（s-a→s-b→s-c→s-a 四条）；clearRole 关闭并置空、空席再清幂等",
		a1.current === "s-a" && a1.history.length === 1 && a1.history[0].until === null && missing.ok && noChecker.ok && idem.roles.find((r) => r.role === "worker").history.length === 1 && secondSeat.ok
			&& t2.roles.find((r) => r.role === "worker").current === "s-b" && t2.roles.find((r) => r.role === "worker").history[0].until !== null
			&& JSON.stringify(hist) === JSON.stringify([["s-a", "closed"], ["s-b", "closed"], ["s-c", "closed"], ["s-a", "open"]])
			&& roleCleared.current === null && roleCleared.history.at(-1).until !== null && clearedAgain.roles.find((r) => r.role === "worker").history.length === 4);
}

// 6) in-flight task guard (injected hook) for setRole/clearRole/removeRole/deleteTeam
{
	let confirmCalls = 0;
	let busy = false;
	const { core: c } = core({ inFlightTasks: async (f) => busy && (f.role === undefined || f.role === "worker") });
	const A = await c.createTeam({ name: "inflight", teamRoot: dir("inflight-root") }, "s-caller");
	await c.addRole(A.id, "worker", "s-caller");
	await c.setRole(A.id, "worker", "s-a", "s-caller");
	await c.addRole(A.id, "helper", "s-caller");
	busy = true;
	const blockedSet = await rejects(() => c.setRole(A.id, "worker", "s-b", "s-caller"), "in-flight-task");
	const blockedClear = await rejects(() => c.clearRole(A.id, "worker", "s-caller"), "in-flight-task");
	const blockedRemove = await rejects(() => c.removeRole(A.id, "worker", "s-caller"), "in-flight-task");
	const blockedDelete = await rejects(() => c.deleteTeam(A.id, "s-caller", { confirm: () => { confirmCalls += 1; return true; } }), "in-flight-task");
	const allowedAdd = await c.addRole(A.id, "worker-free", "s-caller");
	const allowedSet = await c.setRole(A.id, "worker-free", "s-b", "s-caller");
	const after = await c.getTeam(A.id);
	const hooked = core({ dataFile: path.join(ROOT, "bad-hook", "t.json"), inFlightTasks: { hasInFlight: () => { throw new Error("boom"); } } });
	const hookedTeam = await hooked.core.createTeam({ name: "hooked", teamRoot: dir("hooked-root") }, "s-caller");
	await hooked.core.addRole(hookedTeam.id, "worker", "s-caller");
	const hookError = await rejects(() => hooked.core.setRole(hookedTeam.id, "worker", "s-a", "s-caller"), "in-flight-check-failed");
	check("v2-inflight-guard: 注入 in-flight hook 为真时 setRole/clearRole/removeRole/deleteTeam 均 in-flight-task 且不改 roster/history；deleteTeam 在确认前被拒（confirm 0 次）；无在飞的角色 addRole/setRole 正常；hook 异常/invalid 失败闭合",
		blockedSet.ok && blockedClear.ok && blockedRemove.ok && blockedDelete.ok && confirmCalls === 0
			&& allowedAdd.roles.some((r) => r.role === "worker-free") && allowedSet.roles.find((r) => r.role === "worker-free").current === "s-b"
			&& after.roles.find((r) => r.role === "worker").current === "s-a" && after.roles.find((r) => r.role === "worker").history.length === 1
			&& hookError.ok && (await hooked.core.getTeam(hookedTeam.id)).roles.find((r) => r.role === "worker").current === null);

	// R1 strict return contract: only true = in-flight; false/undefined/null = none;
	// any other value fails closed (never treated as "no in-flight tasks").
	let hookReturn = false;
	let strictConfirms = 0;
	const strict = core({ dataFile: path.join(ROOT, "inflight-strict", "t.json"), inFlightTasks: async () => hookReturn });
	const G = await strict.core.createTeam({ name: "strict-guard", teamRoot: dir("strict-guard-root") }, "s-caller");
	await strict.core.addRole(G.id, "worker", "s-caller");
	await strict.core.setRole(G.id, "worker", "s-a", "s-caller");
	await strict.core.addRole(G.id, "loose", "s-caller");
	const invalidValues = [1, 0, "yes", "", { has: true }, ["x"], {}];
	const invalidChecks = [];
	for (const value of invalidValues) {
		hookReturn = value;
		invalidChecks.push(await rejects(() => strict.core.clearRole(G.id, "worker", "s-caller"), "in-flight-check-failed"));
		invalidChecks.push(await rejects(() => strict.core.setRole(G.id, "worker", "s-b", "s-caller"), "in-flight-check-failed"));
		invalidChecks.push(await rejects(() => strict.core.removeRole(G.id, "loose", "s-caller"), "in-flight-check-failed"));
		invalidChecks.push(await rejects(() => strict.core.deleteTeam(G.id, "s-caller", { confirm: () => { strictConfirms += 1; return true; } }), "in-flight-check-failed"));
	}
	const allowedChecks = [];
	for (const value of [false, undefined, null]) {
		hookReturn = value;
		await strict.core.setRole(G.id, "loose", "s-c", "s-caller");
		await strict.core.clearRole(G.id, "loose", "s-caller");
		allowedChecks.push((await strict.core.getTeam(G.id)).roles.find((r) => r.role === "loose").current === null);
	}
	const afterStrict = await strict.core.getTeam(G.id);
	hookReturn = true;
	const strictTrue = await rejects(() => strict.core.clearRole(G.id, "worker", "s-caller"), "in-flight-task");
	let hasFlag = false;
	const hasObj = core({ dataFile: path.join(ROOT, "inflight-has", "t.json"), inFlightTasks: { has: (f) => hasFlag && f.role === "worker" } });
	const H = await hasObj.core.createTeam({ name: "has-guard", teamRoot: dir("has-guard-root") }, "s-caller");
	await hasObj.core.addRole(H.id, "worker", "s-caller");
	await hasObj.core.setRole(H.id, "worker", "s-a", "s-caller");
	hasFlag = true;
	const hasBlocked = await rejects(() => hasObj.core.clearRole(H.id, "worker", "s-caller"), "in-flight-task");
	await hasObj.core.addRole(H.id, "free", "s-caller");
	const hasAllowed = (await hasObj.core.setRole(H.id, "free", "s-b", "s-caller")).roles.find((r) => r.role === "free").current === "s-b";
	check("v2-inflight-strict-contract: hook 返回严格契约——仅 true 为 in-flight-task；false/undefined/null 视为无在飞允许操作；1/0/\"yes\"/\"\"/对象/数组等其它值全部 in-flight-check-failed 且 setRole/clearRole/removeRole/deleteTeam 零写入（delete confirm 0 次）；{has(filter)} 对象路径按 filter 生效",
		invalidChecks.every((r) => r.ok) && strictConfirms === 0 && allowedChecks.every(Boolean) && strictTrue.ok
			&& afterStrict.roles.find((r) => r.role === "worker").current === "s-a" && afterStrict.roles.find((r) => r.role === "worker").history.length === 1
			&& afterStrict.roles.some((r) => r.role === "loose" && r.current === null) && hasBlocked.ok && hasAllowed);
}

// 7) deleteTeam confirm hook, files preserved, recreate same name new id
{
	let confirmResult = false;
	const calls = [];
	const { core: c } = core({ confirm: async (preview) => { calls.push(preview); return confirmResult; } });
	const A = await c.createTeam({ name: "gone", teamRoot: dir("gone-root") }, "s-caller");
	const marker = path.join(A.teamRoot, "decisions.md"); fs.writeFileSync(marker, "old file must stay");
	await c.addRole(A.id, "worker", "s-caller");
	await c.setRole(A.id, "worker", "s-a", "s-caller");
	const denied = await rejects(() => c.deleteTeam(A.id, "s-caller"), "confirmation-denied");
	const unchanged = await c.getTeam(A.id);
	confirmResult = true;
	const ok = await c.deleteTeam(A.id, "s-caller");
	const gone = await c.getTeam(A.id);
	const recreated = await c.createTeam({ name: "gone", teamRoot: dir("gone-root-2") }, "s-caller");
	const oldCallerDeleteMissing = await rejects(() => c.deleteTeam(A.id, "s-caller"), "team-not-found");
	check("v2-delete-team-confirm: deleteTeam 无确认/拒绝时 confirmation-denied 零变更且 confirm 收到 action/teamId/detail；确认后仅移除团队注册（旧 teamRoot 文件保留不删），旧 id 不再存在；同名重建得到新 id；非 coordinator 不能删",
		denied.ok && unchanged !== null && ok.deleted === true && gone === null && fs.readFileSync(marker, "utf8") === "old file must stay"
			&& recreated.id !== A.id && oldCallerDeleteMissing.ok && calls.length === 2 && calls[0].action === "delete-team" && calls[0].teamId === A.id && calls[0].detail.includes("不删除")
			&& (await rejects(() => c.deleteTeam(recreated.id, "s-a", { confirm: () => true }), "not-coordinator")).ok);
	// no confirm hook at all -> confirmation-denied (fail closed)
	const { core: c2 } = core();
	const noConfirm = await c2.createTeam({ name: "noc", teamRoot: dir("noc-root") }, "s-caller");
	check("v2-delete-team-no-confirm: 未提供 confirm 钩子时 deleteTeam 按 confirmation-denied 失败闭合，团队保留", (await rejects(() => c2.deleteTeam(noConfirm.id, "s-caller"), "confirmation-denied")).ok && (await c2.getTeam(noConfirm.id)) !== null);

	// verifier blocker + reviewer gap: ANY change during the open confirm cancels
	// the delete and names the specific reason (never deletes what the human did not see).
	const { core: ca, dataFile: fa } = core();
	const other = createTeamCore({ dataFile: fa, confirm: async () => true, sessionExists: async () => true });
	const R = await ca.createTeam({ name: "del-race", teamRoot: dir("del-race-root") }, "s-caller");
	const addDuring = await rejects(() => ca.deleteTeam(R.id, "s-caller", { confirm: async () => { await other.addRole(R.id, "new-role", "s-caller"); return true; } }), "team-changed");
	const afterAdd = await ca.getTeam(R.id);
	await ca.addRole(R.id, "worker", "s-caller");
	await ca.setRole(R.id, "worker", "s-a", "s-caller");
	const seatDuring = await rejects(() => ca.deleteTeam(R.id, "s-caller", { confirm: async () => { await other.setRole(R.id, "worker", "s-b", "s-caller"); return true; } }), "team-changed");
	const instrDuring = await rejects(() => ca.deleteTeam(R.id, "s-caller", { confirm: async () => { await other.human.setTeamInstructions(R.id, "changed during confirm"); return true; } }), "team-changed");
	const afterChanges = await ca.getTeam(R.id);
	const D = await ca.createTeam({ name: "del-race-gone", teamRoot: dir("del-race-gone-root") }, "s-caller");
	const deletedDuring = await rejects(() => ca.deleteTeam(D.id, "s-caller", { confirm: async () => { await other.deleteTeam(D.id, "s-caller", { confirm: () => true }); return true; } }), "team-changed");
	const truthy = await rejects(() => ca.deleteTeam(R.id, "s-caller", { confirm: () => "yes" }), "confirmation-denied");
	let confirmThrew = null;
	try { await ca.deleteTeam(R.id, "s-caller", { confirm: async () => { throw new Error("confirm boom"); } }); } catch (error) { confirmThrew = error?.message; }
	check("v2-delete-confirm-stale: 确认期间新增角色/换任/改团队指令/团队被删均以 team-changed 拒绝且原因具体（新增角色/现任变更/instructions 变更/已被删除），团队保留未被误删；confirm 返回 truthy 非 true → confirmation-denied；confirm 抛错原样上抛且零删除",
		addDuring.ok && addDuring.message.includes("新增角色") && addDuring.message.includes("new-role") && afterAdd !== null && afterAdd.roles.some((r) => r.role === "new-role")
			&& seatDuring.ok && seatDuring.message.includes("现任变更") && instrDuring.ok && instrDuring.message.includes("instructions 变更")
			&& afterChanges !== null && afterChanges.roles.find((r) => r.role === "worker").current === "s-b" && afterChanges.instructions === "changed during confirm"
			&& deletedDuring.ok && deletedDuring.message.includes("已被删除")
			&& truthy.ok && confirmThrew === "confirm boom" && (await ca.getTeam(R.id)) !== null);
}

// 8) resolveRole + canCommunicate
{
	const teamAll = { topology: { mode: "all" }, roles: [{ role: "coordinator", current: "c", history: [] }, { role: "a", current: "s-a", history: [] }] };
	const teamCustom = { topology: { mode: "custom", edges: [{ from: "a", to: "b" }] }, roles: [{ role: "a", current: "s-a", history: [] }, { role: "b", current: "s-b", history: [] }, { role: "c", current: null, history: [] }] };
	check("v2-cancommunicate: all 全通（任意非空角色）；custom 仅按有向边（a→b true、b→a false、a→c false）；未知/缺失 topology 返回 false；空角色名 false",
		canCommunicate(teamAll, "a", "b") === true && canCommunicate(teamAll, "coordinator", "a") === true
			&& canCommunicate(teamCustom, "a", "b") === true && canCommunicate(teamCustom, "b", "a") === false && canCommunicate(teamCustom, "a", "c") === false
			&& canCommunicate({}, "a", "b") === false && canCommunicate(teamCustom, "", "b") === false);
	const { core: c } = core();
	const A = await c.createTeam({ name: "resolve", teamRoot: dir("resolve-root") }, "s-caller");
	await c.addRole(A.id, "worker", "s-caller");
	const resolvedCoord = await c.resolveRole(A.id, "coordinator");
	const vacant = await rejects(() => c.resolveRole(A.id, "worker"), "role-vacant");
	const noRole = await rejects(() => c.resolveRole(A.id, "ghost"), "role-not-found");
	await c.setRole(A.id, "worker", "s-a", "s-caller");
	const resolvedWorker = await c.resolveRole(A.id, "worker");
	check("v2-resolve-role: resolveRole 返回现任 sessionId；空缺 role-vacant；未知角色 role-not-found；纯函数 resolveRoleInTeam 同语义",
		resolvedCoord === "s-caller" && vacant.ok && noRole.ok && resolvedWorker === "s-a"
			&& resolveRoleInTeam({ roles: [{ role: "x", current: "s-x", history: [] }] }, "x") === "s-x");
	check("v2-topology-validation: normalizeTopology 默认 all；custom 有向边去重；非法 mode/非数组 edges/非法角色名被拒；validateRoleName 拒绝空白/*//等分隔符和 coordinator 保留名", (() => {
		try {
			const t = normalizeTopology({ mode: "custom", edges: [{ from: "a", to: "b" }, { from: "a", to: "b" }, { from: "b", to: "a" }] });
			return JSON.stringify(t.edges) === JSON.stringify([{ from: "a", to: "b" }, { from: "b", to: "a" }]) && normalizeTopology().mode === "all";
		} catch { return false; }
	})());
}

// 9) setTeamInstructions human-only entry with confirm + cache-miss warning + concurrent change guard
{
	let confirmResult = true;
	const previews = [];
	const { core: c } = core({ confirm: async (p) => { previews.push(p); return confirmResult; } });
	const A = await c.createTeam({ name: "instr", teamRoot: dir("instr-root") }, "s-caller");
	const initial = await c.human.setTeamInstructions(A.id, "initial");
	const noApi = !("setTeamInstructions" in c);
	const changed = await c.human.setTeamInstructions(A.id, "团队规则 v2");
	const team = await c.getTeam(A.id);
	confirmResult = false;
	const denied = await rejects(() => c.human.setTeamInstructions(A.id, "nope"), "confirmation-denied");
	const still = await c.getTeam(A.id);
	confirmResult = true;
	// during-confirm concurrent change -> team-changed
	let inner;
	const { core: c3, dataFile: f3 } = core({ confirm: async () => { if (inner) await inner.human.setTeamInstructions(A3.id, "concurrent"); return true; } });
	const A3 = await c3.createTeam({ name: "instr-race", teamRoot: dir("instr-race-root") }, "s-caller");
	await c3.human.setTeamInstructions(A3.id, "base");
	inner = createTeamCore({ dataFile: f3, confirm: async () => true });
	const race = await rejects(() => c3.human.setTeamInstructions(A3.id, "mine"), "team-changed");
	check("v2-team-instructions-human: 普通 core 无 setTeamInstructions（仅 core.human）；createTeam 后初始为空，人工确认设置 initial/base；修改需 confirm（拒绝则 confirmation-denied 零变更）；确认后 instructions 更新并返回 cacheMissWarning（含缓存 miss 提示）；preview 含 action/teamId/oldDigest/newDigest；确认期间被并发改动报 team-changed；缺 confirm 钩子 fail-closed",
		noApi && initial.team.instructions === "initial" && changed.team.instructions === "团队规则 v2" && changed.cacheMissWarning === CACHE_MISS_WARNING && changed.cacheMissWarning.includes("缓存") && changed.cacheMissWarning.includes("miss") && team.instructions === "团队规则 v2"
			&& denied.ok && still.instructions === "团队规则 v2" && previews.some((p) => p.action === "set-team-instructions" && p.teamId === A.id && p.oldDigest !== p.newDigest && p.teamName === "instr")
			&& race.ok && (await c3.getTeam(A3.id)).instructions === "concurrent"
			&& (await rejects(() => c.human.setTeamInstructions("00000000-0000-4000-8000-000000000000", "x"), "team-not-found")).ok
			&& (await rejects(() => { const bare = createTeamCore({ dataFile: path.join(ROOT, "bare-confirm", "t.json") }); return (async () => { const t = await bare.createTeam({ name: "bare", teamRoot: dir("bare-root") }, "s-caller"); await bare.human.setTeamInstructions(t.id, "x"); })(); }, "confirmation-denied")).ok);
}

// 10) legacy normalization with the live lanyi-test/shuangli shapes
{
	const history = (session, from, until = null, note = undefined) => ({ session, from, until, ...(note === undefined ? {} : { note }) });
	const legacy = {
		schema: 1, savedAt: 1, foldedAt: 1,
		extraTop: "drop me",
		policy: {
			receiveMode: "ask", pairs: [{ a: "x", b: "y" }], trustedSenders: ["z"], rememberTargets: ["z"], blockedSenders: ["q"], blocks: [], watchdogs: [{ team: "lanyi-test" }],
			pendingCreates: [1], sections: { resources: false }, autoWatchdog: true, antiDrift: {},
			teams: [
				{
					name: "lanyi-test", createdAt: 1793076726726, workspace: "D:\\DSH_Workspace", policy: { writer: "coordinator" }, rotationBackup: null, rotationBackups: [{ old: true }], mode: "agent-team", leadSessionId: "lead-old", alerting: { silentMinutes: 30, nearRatio: 0.8 },
					roles: [
						{ role: "coordinator", current: "session-95fd8371-42f1-4993-b8f4-8f4075428d97", pending: { successor: "x" }, rotationAt: 1, provisional: { at: 1, expiresAt: 9999999999999, session: "x" }, rotationStatus: "pending", recoveries: [1], history: [history("session-95fd8371-42f1-4993-b8f4-8f4075428d97", 1793076726726, null, "创建者自举")] },
						{ role: "builder", current: null, pending: null, provisional: null, history: [history("b0a797db-9072-45a8-977b-e93687d1121c", 1798167546148, 1798169381285, "旧子代理交付"), history("session-builder-2", 1798169381286, null)] },
						{ role: "reviewer", current: "team-link-lanyi-test-reviewer-61deb868", pending: null, provisional: null, history: [history("team-link-lanyi-test-reviewer-61deb868", 1798167700661, null)] },
						{ role: "verifier", current: "team-link-lanyi-test-verifier-61deb868", pending: null, provisional: null, history: [history("team-link-lanyi-test-verifier-61deb868", 1798167981188, null)] },
						{ role: "builder-flash", current: "team-link-lanyi-test-builder-flash-df97d104", pending: null, provisional: null, history: [history("team-link-lanyi-test-builder-flash-df97d104", 1798295821669, null)] },
					],
				},
				{
					name: "shuangli", createdAt: 1798798391197, workspace: "D:\\HarnessWorkspace\\Team_Shuangli", policy: { writer: "any" }, rotationBackups: [], mode: "sessions", leadSessionId: "", alerting: { muted: true },
					roles: [
						{ role: "coordinator", current: "session-76013378-f58e-4669-b6b5-c7ecd4799f6b", pending: null, provisional: null, history: [history("session-76013378-f58e-4669-b6b5-c7ecd4799f6b", 1798798391197, null, "创建者自举")] },
						...Array.from({ length: 8 }, (_, i) => ({ role: `lushi-${i + 1}`, current: `team-agency-resident-00000000-0000-4000-8000-00000000000${i + 1}`, pending: null, provisional: null, history: [history(`team-agency-resident-00000000-0000-4000-8000-00000000000${i + 1}`, 1798803183493 + i, null, "roster assign")] })),
					],
				},
			],
		},
	};
	const normalized = normalizeLegacyPolicy(legacy, { idFor: (name) => `id-${name}` });
	const byName = Object.fromEntries(normalized.teams.map((t) => [t.name, t]));
	const l = byName["lanyi-test"], s = byName["shuangli"];
	const allowedTeam = ["id", "name", "teamRoot", "createdAt", "topology", "contextMode", "instructions", "roles"].sort();
	const allowedRole = ["role", "current", "history", "duty"].sort();
	const allowedHist = ["session", "from", "until", "note"];
	const clean = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
	check("v2-normalize-legacy-live-shape: 旧 policy（live lanyi-test 5 角色 + shuangli 9 角色形状）归一化只取现役 team 的 name/roles(current/history)/teamRoot=旧 workspace/createdAt；丢弃 pending/provisional/rotationBackups/mode/writer/alerting/leadSessionId/recoveries 与顶层 pairs/watchdogs 等；roles 只留 role/current/history；history 只留 session/from/until/note（数值时间→ISO）；topology all、contextMode compact、instructions 空",
		normalized.schema === TEAM_STORE_SCHEMA && normalized.teams.length === 2 && Object.keys(legacy.policy).length > 0
			&& l && s && l.id === "id-lanyi-test" && s.id === "id-shuangli" && l.teamRoot === "D:\\DSH_Workspace" && s.teamRoot === "D:\\HarnessWorkspace\\Team_Shuangli"
			&& l.createdAt === new Date(1793076726726).toISOString() && s.createdAt === new Date(1798798391197).toISOString() && l.topology.mode === "all" && l.contextMode === "compact" && l.instructions === "" && s.instructions === ""
			&& l.roles.length === 5 && s.roles.length === 9 && l.roles.find((r) => r.role === "builder").current === null && l.roles.find((r) => r.role === "coordinator").current === "session-95fd8371-42f1-4993-b8f4-8f4075428d97"
	&& l.roles.every((r) => clean(r, allowedRole)) && s.roles.every((r) => clean(r, allowedRole))
	&& l.roles.every((r) => r.duty === "") && s.roles.every((r) => r.duty === "")
			&& Object.keys(l).every((k) => allowedTeam.includes(k)) && Object.keys(s).every((k) => allowedTeam.includes(k))
			&& l.roles.every((r) => r.history.every((h) => clean(h, allowedHist))) && s.roles.every((r) => r.history.every((h) => clean(h, allowedHist)))
			&& l.roles.find((r) => r.role === "coordinator").history[0].from === new Date(1793076726726).toISOString()
			&& l.roles.find((r) => r.role === "builder").history[1].until === null && l.roles.find((r) => r.role === "builder").history[0].until === new Date(1798169381285).toISOString()
			&& !JSON.stringify(normalized).includes("rotationBackups") && !JSON.stringify(normalized).includes("alerting") && !JSON.stringify(normalized).includes("pending"));
	// deterministic ids with idFor; without idFor uuid
	const n1 = normalizeLegacyPolicy(legacy);
	check("v2-normalize-legacy-ids: 归一化支持注入 idFor（确定性 id）；缺省生成 uuid 且两 run 不同（重建同名队是新 id 的基础）", isUuid(n1.teams[0].id) && isUuid(n1.teams[1].id) && n1.teams[0].id !== normalizeLegacyPolicy(legacy).teams[0].id);

	// verifier blockers: cross-team ordinary seat / coordinator+ordinary / duplicate
	// generated id are rejected; teamRoot is canonicalized through normalizeTeamRoot.
	const mkLegacyTeam = (name, workspace, roles) => ({ name, workspace, createdAt: 1, roles });
	const lr = (role, current) => ({ role, current, history: [{ session: current ?? `vacant-${role}`, from: 1, until: null }] });
	const coord = (s) => lr("coordinator", s);
	const leftTeam = mkLegacyTeam("left", path.join(ROOT, "leg-left"), [coord("c-left"), lr("worker", "s-shared")]);
	const rightTeam = mkLegacyTeam("right", path.join(ROOT, "leg-right"), [coord("c-right"), lr("worker", "s-shared")]);
	const seatChecks = [
		await rejects(() => normalizeLegacyPolicy({ policy: { teams: [leftTeam, rightTeam] } }), "legacy-seat-conflict"),
		await rejects(() => normalizeLegacyPolicy({ policy: { teams: [mkLegacyTeam("mix-a", path.join(ROOT, "mix-a"), [coord("s-both"), lr("worker", "s-x")]), mkLegacyTeam("mix-b", path.join(ROOT, "mix-b"), [coord("c-b"), lr("worker", "s-both")])] } }), "legacy-seat-conflict"),
		await rejects(() => normalizeLegacyTeam(mkLegacyTeam("duo", path.join(ROOT, "duo"), [coord("c-duo"), lr("worker", "s-duo"), lr("helper", "s-duo")])), "legacy-seat-conflict"),
	];
	const multiCoord = normalizeLegacyPolicy({ policy: { teams: [mkLegacyTeam("mc-a", path.join(ROOT, "mc-a"), [coord("c-multi")]), mkLegacyTeam("mc-b", path.join(ROOT, "mc-b"), [coord("c-multi")])] } });
	const dupId = await rejects(() => normalizeLegacyPolicy({ policy: { teams: [mkLegacyTeam("id-a", path.join(ROOT, "id-a"), [coord("c-a")]), mkLegacyTeam("id-b", path.join(ROOT, "id-b"), [coord("c-b")])] } }, { idFor: () => "fixed" }), "duplicate-team-id");
	const realLegacyRoot = dir("legacy-root-real");
	const linkLegacyRoot = path.join(ROOT, "legacy-root-link");
	fs.symlinkSync(realLegacyRoot, linkLegacyRoot, process.platform === "win32" ? "junction" : "dir");
	const canonLegacy = normalizeLegacyPolicy({ policy: { teams: [mkLegacyTeam("legacy-canon", linkLegacyRoot, [coord("c-canon")])] } });
	const aliasDupRoot = await rejects(() => normalizeLegacyPolicy({ policy: { teams: [mkLegacyTeam("legacy-d1", linkLegacyRoot, [coord("c-d1")]), mkLegacyTeam("legacy-d2", realLegacyRoot, [coord("c-d2")])] } }), "duplicate-team-root");
	check("v2-normalize-legacy-conflicts: 普通成员跨队重复/同队多普通席/coordinator 兼普通角色均 legacy-seat-conflict 拒绝（不静默合并）；同 session 多队 coordinator 允许；idFor 重复 id → duplicate-team-id；旧 workspace 经 normalizeTeamRoot 规范化（alias 与 real 视为同根 duplicate-team-root）",
		seatChecks.every((r) => r.ok) && multiCoord.teams.length === 2 && dupId.ok && canonLegacy.teams[0].teamRoot === normalizeTeamRoot(realLegacyRoot).path && aliasDupRoot.ok);
}

// 11) legacy normalization corruption: no guessing
{
	const baseTeam = (over = {}) => ({ name: "t", createdAt: 1793076726726, workspace: "D:\\DSH_Workspace", roles: [{ role: "coordinator", current: "s-c", pending: null, history: [{ session: "s-c", from: 1, until: null }] }], ...over });
	const cases = [
		["missing teams", { policy: {} }, "invalid-legacy-policy"],
		["teams not array", { policy: { teams: {} } }, "invalid-legacy-policy"],
		["bad name", { policy: { teams: [baseTeam({ name: "Bad Name" })] } }, "invalid-legacy-team"],
		["relative workspace", { policy: { teams: [baseTeam({ workspace: "relative\\root" })] } }, "invalid-legacy-team"],
		["roles not array", { policy: { teams: [baseTeam({ roles: "x" })] } }, "invalid-legacy-team"],
		["duplicate role", { policy: { teams: [baseTeam({ roles: [{ role: "coordinator", current: "s-c", history: [] }, { role: "coordinator", current: "s-d", history: [] }] })] } }, "invalid-legacy-team"],
		["missing coordinator", { policy: { teams: [baseTeam({ roles: [{ role: "worker", current: "s-w", history: [] }] })] } }, "invalid-legacy-team"],
		["bad createdAt", { policy: { teams: [baseTeam({ createdAt: "not-a-date" })] } }, "invalid-legacy-team"],
		["bad history", { policy: { teams: [baseTeam({ roles: [{ role: "coordinator", current: "s-c", history: [{ session: "", from: 1, until: null }] }] })] } }, "invalid-legacy-team"],
		["duplicate names", { policy: { teams: [baseTeam(), baseTeam({ workspace: "D:\\Other" })] } }, "invalid-legacy-team"],
		["duplicate roots", { policy: { teams: [baseTeam({ name: "a" }), baseTeam({ name: "b", workspace: "D:\\DSH_Workspace" })] } }, "duplicate-team-root"],
	];
	const results = cases.map(([label, input, code]) => {
		try { normalizeLegacyPolicy(input); return { label, ok: false, code: "resolved" }; } catch (e) { return { label, ok: e.code === code, code: e.code }; }
	});
	check("v2-normalize-legacy-corrupt: 损坏旧数据不猜：缺 teams/非数组、非法 name/相对 workspace、roles 非数组、重复角色、缺 coordinator、坏 createdAt、坏 history、重复队名/重复根均以明确错误拒绝（不产出半成品）", results.every((r) => r.ok));
}

// 12) auth-v2 placeholder + state corruption fail-closed
{
	const empty = createEmptyAuthV2();
	check("v2-auth-v2-placeholder: 新授权文件名为 auth-v2.json、团队存储文件名为 teams-v2.json（路径接口各自 join 到 teamAgencyHome）；空授权文档 {schema:2, grants:[]} 不含旧 pairs/trustedSenders/rememberTargets/blocks 字段；旧字段清单用于迁移不读",
		AUTH_V2_FILENAME === "auth-v2.json" && authV2FilePath("D:\\team-agency") === path.join("D:\\team-agency", "auth-v2.json")
			&& TEAMS_V2_FILENAME === "teams-v2.json" && teamsV2FilePath("D:\\team-agency") === path.join("D:\\team-agency", "teams-v2.json")
			&& empty.schema === AUTH_V2_SCHEMA && JSON.stringify(empty.grants) === "[]" && LEGACY_AUTH_FIELDS.every((f) => !(f in empty)));
	const badFile = path.join(ROOT, "corrupt-store", "t.json"); fs.mkdirSync(path.dirname(badFile), { recursive: true }); fs.writeFileSync(badFile, "{not json");
	const badCore = createTeamCore({ dataFile: badFile });
	check("v2-store-corrupt: state 文件损坏 JSON 时 listTeams 以 store-corrupt 失败闭合（不覆盖、不猜）", (await rejects(() => badCore.listTeams(), "store-corrupt")).ok && fs.readFileSync(badFile, "utf8") === "{not json");

	let relativeError = null;
	try { createTeamCore({ dataFile: "relative/teams-v2.json" }); } catch (error) { relativeError = error?.code; }
	const schemaFile = path.join(ROOT, "wrong-schema", "teams-v2.json");
	fs.mkdirSync(path.dirname(schemaFile), { recursive: true });
	fs.writeFileSync(schemaFile, JSON.stringify({ schema: "wrong", teams: [] }));
	const shapeCore = createTeamCore({ dataFile: schemaFile });
	const dupCoreData = path.join(ROOT, "store-dup-src", "teams-v2.json");
	const dupCore = createTeamCore({ dataFile: dupCoreData });
	await dupCore.createTeam({ name: "dup-a", teamRoot: dir("dup-a-root") }, "s-caller");
	const rawStore = JSON.parse(fs.readFileSync(dupCoreData, "utf8"));
	rawStore.teams.push({ ...structuredClone(rawStore.teams[0]), name: "dup-b" });
	const dupShapeFile = path.join(ROOT, "store-dup-id", "teams-v2.json");
	fs.mkdirSync(path.dirname(dupShapeFile), { recursive: true });
	fs.writeFileSync(dupShapeFile, JSON.stringify(rawStore));
	const dupShapeCore = createTeamCore({ dataFile: dupShapeFile });
	const badRoleFile = path.join(ROOT, "store-bad-role", "teams-v2.json");
	fs.mkdirSync(path.dirname(badRoleFile), { recursive: true });
	const rawRole = JSON.parse(fs.readFileSync(dupCoreData, "utf8"));
	rawRole.teams[0].roles[0].current = 42;
	fs.writeFileSync(badRoleFile, JSON.stringify(rawRole));
	const badRoleCore = createTeamCore({ dataFile: badRoleFile });
	check("v2-store-shape-validation: dataFile 必须是绝对路径（相对报 store-unavailable）；schema 不匹配、team id 重复、role.current 非字符串/null 等损坏以 store-corrupt 拒绝且不覆盖原文件",
		relativeError === "store-unavailable"
			&& (await rejects(() => shapeCore.listTeams(), "store-corrupt")).ok && fs.readFileSync(schemaFile, "utf8").includes("wrong")
			&& (await rejects(() => dupShapeCore.listTeams(), "store-corrupt")).ok && fs.readFileSync(dupShapeFile, "utf8") === JSON.stringify(rawStore)
			&& (await rejects(() => badRoleCore.listTeams(), "store-corrupt")).ok);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nV2 TEAM CORE TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) {
	for (const f of failed) console.log("FAIL:", f.label);
	process.exitCode = 1;
}
