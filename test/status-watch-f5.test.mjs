// F5 定向测试：compact status（纯读≤8行+分页+团队过滤）、action=help、disarm-team 持久化与 ensure 跳过。
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compactStatusLines, helpText, readCompactPaging } from "../lib/status-compact.js";
import { disarmFilePath, disarmTeam, disarmedTeamSet, disarmedTeamSetSync, isTeamDisarmed, readDisarmStateSync } from "../lib/watchdog-disarm.js";
import { armTeamDisarmGuard, ensureTeamAutoWatchdogs } from "../lib/watchdog-helpers.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const root = await mkdtemp(path.join(os.tmpdir(), "dsh-agency-f5-"));
process.env.DSH_HOME = root;

const makeTeam = (name, roleSession, mode = "sessions") => ({
	name, mode, workspace: path.join(root, name),
	policy: { writer: "coordinator" },
	roles: [{ role: "coordinator", current: roleSession, pending: null, history: [] }, { role: "worker-a", current: null, pending: null, history: [] }],
});
const teamA = makeTeam("team-a", "session-a");
const teamB = makeTeam("team-b", "session-b");
const view = { teams: [teamA, teamB], watchdogs: [{ id: "wd-auto-a", origin: "auto", team: "team-a", watcherSession: "session-a", targets: [] }] };

try {
	// 1) compact status: 只调 peek、不调 get()；不扫 sessionQuery/黑板；首行落点；≤8 行；分页前后衔接
	let getCalls = 0;
	let sessionQueryCalls = 0;
	const policy = {
		peek: () => view,
		get: () => { getCalls += 1; return view; },
		placementLine: () => "存储：测试落点（file）",
	};
	const ctx = { agents: { get: (id) => ({ id }) }, sessionQuery: { listSessions: () => { sessionQueryCalls += 1; throw new Error("must not scan sessions"); }, readSurface: () => { sessionQueryCalls += 1; throw new Error("must not read logs"); } } };
	const defaultPage = await compactStatusLines({ policy, ctx, exec: { agent: { id: "session-a" } }, limit: 8, cursor: 0 });
	const first = await compactStatusLines({ policy, ctx, exec: { agent: { id: "session-a" } }, limit: 5, cursor: 0 });
	const nextLine = first.find((line) => line.startsWith("下一页：view=compact"));
	const nextCursor = nextLine ? Number(/cursor=(\d+)/u.exec(nextLine)[1]) : null;
	const second = nextCursor === null ? [] : await compactStatusLines({ policy, ctx, exec: { agent: { id: "session-a" } }, limit: 5, cursor: nextCursor });
	const filtered = await compactStatusLines({ policy, ctx, exec: { agent: { id: "session-a" } }, teamName: "team-b", limit: 8, cursor: 0 });
	check("A81-compact-no-io-side-effects: compact 只调 policy.peek（不调 get）、不扫 sessions/日志；首行是落点；默认页 ≤8 行；下一页游标可续读且不重复；team 过滤生效；任务摘要走有界 tasks.md 索引（无文件=空）", getCalls === 0 && sessionQueryCalls === 0 && first[0] === "存储：测试落点（file）" && defaultPage.length <= 8 && first.length <= 5 && nextLine !== undefined && second.length <= 5 && second.some((line) => line.includes("团队 team-b")) && filtered.some((line) => line.includes("团队 team-b")) && !filtered.some((line) => line.includes("团队 team-a")) && first.join("\n").includes("看门狗 自动1条") && filtered.join("\n").includes("看门狗 未开启") && defaultPage.join("\n").includes("任务：未结 0 · 争议 0 · 最近变更 无（空）") && first.join("\n").includes("未读 未知（无未读索引）") && first.join("\n").includes("待恢复：未索引"));
	// 2) 分页参数校验
	{
		check("A81-compact-paging-bounds: limit 默认 8、范围 3..20；cursor 必须非负整数；非法页拒绝", readCompactPaging(undefined, undefined).value.limit === 8 && readCompactPaging(3, 0).value.cursor === 0 && readCompactPaging(2, 0).error !== undefined && readCompactPaging(21, 0).error !== undefined && readCompactPaging(8, -1).error !== undefined && readCompactPaging(8, 1.5).error !== undefined);
	}
	// 3) help 文案覆盖关键入口与默认值
	{
		const help = helpText();
		check("A81-status-help: help 覆盖 status compact/forensics/help、send task、watch disarm-team、默认 autoWatchdog=false/resources=false/ask，且不含装饰 ** 或 ★", help.includes("view=compact") && help.includes("action=forensics") && help.includes("action=help") && help.includes("assign / claim / done / block / finish / notify") && help.includes("disarm-team") && help.includes("autoWatchdog=false") && help.includes("sections.resources=false") && help.includes("receiveMode=ask") && !help.includes("**") && !help.includes("★"));
	}
	// 4) disarm 持久化 + 幂等（不改 policy 顶层键）
	{
		const result1 = await disarmTeam("team-a");
		const result2 = await disarmTeam("team-a");
		const raw = JSON.parse(await readFile(disarmFilePath(), "utf8"));
		check("A81-disarm-team-persist: disarm-team 写 per-team 状态文件（schema=1，teams 含 team-a），幂等第二次 changed=false，isTeamDisarmed/disarmedTeamSet 可读", result1.changed === true && result2.changed === false && raw.schema === 1 && raw.teams.includes("team-a") && (await isTeamDisarmed("team-a")) === true && (await disarmedTeamSet()).has("team-a"));
	}
	// 5) ensureTeamAutoWatchdogs 跳过已 disarm 的队（显式 arm-team 亦然）
	{
		let updates = 0;
		const policyStub = { get: () => ({ autoWatchdog: false, teams: [teamA, teamB], watchdogs: [] }), update: async () => { updates += 1; } };
		const fakeWatchdog = { schedule: () => {}, cancel: () => {} };
		const reports = await ensureTeamAutoWatchdogs({}, policyStub, fakeWatchdog, { teams: [teamA, teamB], explicit: true });
		const repA = reports.find((entry) => entry.team === "team-a");
		const repB = reports.find((entry) => entry.team === "team-b");
		check("A81-disarm-stays-off: ensureTeamAutoWatchdogs（即使 explicit:true）对已 disarm 的 team-a 报 skip 且不写 policy；未 disarm 的 team-b 仍进入正常 ensure 路径", repA?.state === "skip" && repA.reason.includes("disarm-team") === true && repB !== undefined && repB.reason !== repA.reason && updates === 0);
	}
	// 6) 状态卡 compact 展示已关闭
	{
		await disarmTeam("team-a");
		const lines = await compactStatusLines({ policy, ctx, exec: {}, limit: 8, cursor: 0 });
		check("A81-compact-watch-mode: compact 卡显示 看门狗 已关闭(disarm-team)（优先于 auto 行）", lines.join("\n").includes("看门狗 已关闭(disarm-team)"));
	}
	// 6b) S3: compact 任务摘要（有界 tasks.md 活跃档索引）+ help topic 过滤
	{
		const tasksDir = path.join(root, "team-b", "team", "team-b");
		await mkdir(tasksDir, { recursive: true });
		await writeFile(path.join(tasksDir, "tasks.md"), [
			"1 | 2026-12-31T00:00:01.000Z | session-a | plan | t-1 | 待做",
			"2 | 2026-12-31T00:00:02.000Z | session-b | claim | t-2 | 已认领",
			"3 | 2026-12-31T00:00:03.000Z | session-b | done | t-2 | 完成",
			"4 | 2026-12-31T00:00:04.000Z | session-a | claim | t-3 | 已认领",
			"5 | 2026-12-31T00:00:05.000Z | session-a | dispute | t-3 | 存疑",
		].join("\n"));
		const lines = await compactStatusLines({ policy, ctx, exec: {}, teamName: "team-b", limit: 8, cursor: 0 });
		const joined = lines.join("\n");
		check("A81-compact-task-summary: 任务摘要给出未结/争议/最近变更（只读活跃 tasks.md 最近 500 行），最近变更带 seq 与时间", joined.includes("任务：未结 2 · 争议 1 · 最近变更 tasks #5（2026-12-31T00:00:05.000Z）") && joined.includes("待恢复：未索引"));
		const sendHelp = helpText("send");
		const unknownHelp = helpText("nope");
		check("A81-status-help-topics: help topic 返回对应主题子集（send 不夹带 status 的 view=compact）；未知 topic 给出可用 topic 列表", sendHelp.includes("team_agency_send") && !sendHelp.includes("view=compact") && unknownHelp.includes("未知 topic=nope") && unknownHelp.includes("status / send / tasks / roster / rotate / recover / watch / block / summon / defaults") && unknownHelp.includes("team_agency_summon"));
	}
	// 7) 损坏的 disarm 文件：disarmTeam fail-closed（不覆盖）；读取面报错；ensure/arm-team/compact 全部 fail-closed
	{
		await mkdir(path.dirname(disarmFilePath()), { recursive: true });
		await writeFile(disarmFilePath(), "{not-json", "utf8");
		const bad = await disarmTeam("team-c");
		const set = await disarmedTeamSet();
		const state = readDisarmStateSync();
		const guard = armTeamDisarmGuard([teamA, teamB]);
		let updates = 0;
		const policyStub = { get: () => ({ autoWatchdog: true, teams: [teamA, teamB], watchdogs: [] }), update: async () => { updates += 1; } };
		const reports = await ensureTeamAutoWatchdogs({}, policyStub, { schedule: () => { throw new Error("must not schedule"); }, cancel: () => {} }, { teams: [teamA, teamB], explicit: true });
		const lines = await compactStatusLines({ policy, ctx, exec: {}, limit: 8, cursor: 0 });
		const joined = lines.join("\n");
		check("A81-disarm-corrupt-fail-closed: 损坏的 watchdog-disarm.json ⇒ disarmTeam 报错且不覆盖原字节；状态读取报 error 且不抛；arm-team 守卫拒绝；ensure 整轮 skip 且零写入/零调度；compact 显示不可读与看门狗未知", bad.error !== undefined && (await readFile(disarmFilePath(), "utf8")) === "{not-json" && set.size === 0 && state.error !== null && state.teams.size === 0 && disarmedTeamSetSync().size === 0 && guard.error !== undefined && guard.error.includes("不可读") && reports.length === 1 && reports[0].team === "*" && reports[0].state === "skip" && reports[0].reason.includes("fail-closed") && updates === 0 && joined.includes("watchdog-disarm 状态不可读") && joined.includes("看门狗 未知(disarm 不可读)"));
	}
} finally {
	delete process.env.DSH_HOME;
	await rm(root, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF5 STATUS/WATCH TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
