// 0.10.2 Step 3c — team creation form (host userQuestions, neutral ask).
// DSH 0.4.0-rc.1 supports free-text questions: optionless questions are answered
// via answers[].custom (selected:[]), while the mode question offers options
// and also accepts a typed custom override.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createV2Runtime } from "../lib/v2/plugin.js";
import { runTeamAction, TEAM_CREATE_FORM_IDS, parseTeamCreateFormAnswer } from "../lib/v2/team-admin.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2form-"));
let dirSeq = 0;
function dir(name) { const p = path.join(ROOT, `${name}-${++dirSeq}`); fs.mkdirSync(p, { recursive: true }); return p; }

const CALLER = "s-form-caller";
function makeAgent(id) {
	return {
		id, status: "idle",
		session: { id, header: { id, cwd: ROOT, agentPreset: "standard", createdAt: 1_700_000_000_000 } },
		followups: [], steers: [], followup(message) { this.followups.push(message); }, steer(message) { this.steers.push(message); },
	};
}
function makeHost() {
	const live = new Map();
	const agents = { get: (id) => live.get(id) };
	const sessionQuery = {
		async listSessions() { return [...live.keys()].map((id) => ({ header: { id, createdAt: 1_700_000_000_000, cwd: ROOT, agentPreset: "standard", origin: null, parentSession: null, delegationDepth: 0 }, live: true, persisted: true })); },
		async observeSession(id) { const a = live.get(id); if (a === undefined) { const e = new Error("not found"); e.name = "SessionPersistenceNotFoundError"; throw e; } return { header: a.session.header, projections: { values: { agentPreset: "standard" } }, [Symbol.dispose]() {} }; },
	};
	return { live, agents, sessionQuery };
}
function makeRuntime(host) {
	return createV2Runtime({
		ctx: { agents: host.agents, sessionQuery: host.sessionQuery, get: () => undefined },
		home: dir("form-home"), now: () => 1_800_000_000_000, contextWatchPollIntervalMs: 1000, setTimer: () => 1, clearTimer: () => {},
	});
}

function goodAnswer(name, root, mode = "compact", modeStyle = "selected") {
	return {
		answers: [
			{ id: TEAM_CREATE_FORM_IDS.name, selected: [], custom: name },
			{ id: TEAM_CREATE_FORM_IDS.teamRoot, selected: [], custom: root },
			modeStyle === "custom"
				? { id: TEAM_CREATE_FORM_IDS.contextMode, selected: [], custom: mode }
				: { id: TEAM_CREATE_FORM_IDS.contextMode, selected: [mode] },
		],
	};
}
function formFor(name, root, mode = "compact", modeStyle = "selected") {
	return { userQuestions: { ask: async () => goodAnswer(name, root, mode, modeStyle) } };
}

const host = makeHost();
const callerAgent = makeAgent(CALLER);
host.live.set(CALLER, callerAgent);
const rt = makeRuntime(host);

// ---------------------------------------------------------------------------
// 1) normal form collection (3 questions), suggestions, answer authority, handoff mode + contextWatch
// ---------------------------------------------------------------------------
{
	const alphaRoot = dir("alpha-root");
	const captured = [];
	const alphaAsk = { ask: async (request) => { captured.push(request); return goodAnswer("alpha-form", alphaRoot, "compact"); } };
	const created = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER, userQuestions: alphaAsk, agent: callerAgent });
	const req = captured[0];
	const qName = req?.questions?.find((q) => q.id === TEAM_CREATE_FORM_IDS.name);
	const qRoot = req?.questions?.find((q) => q.id === TEAM_CREATE_FORM_IDS.teamRoot);
	const qMode = req?.questions?.find((q) => q.id === TEAM_CREATE_FORM_IDS.contextMode);
	const alpha = await rt.core.getTeam(created.team?.id);
	// suggestions shown, answers win
	const betaRoot = dir("beta-root");
	const betaCaptured = [];
	const betaAsk = { ask: async (request) => { betaCaptured.push(request); return goodAnswer("beta-form", betaRoot, "compact"); } };
	const suggestedName = "suggested-name", suggestedRoot = dir("suggested-root");
	const beta = await runTeamAction({ core: rt.core, args: { action: "create", team: suggestedName, teamRoot: suggestedRoot, contextMode: "handoff-alert" }, caller: CALLER, userQuestions: betaAsk, agent: callerAgent });
	const betaReqText = (betaCaptured[0]?.questions ?? []).map((q) => `${q.question ?? ""}\n${q.detail ?? ""}`).join("\n");
	const betaTeam = await rt.core.getTeam(beta.team?.id);
	// handoff-alert via typed custom override; contextWatch arg flows through (default 70/all when omitted)
	const handoffRoot = dir("handoff-root");
	const handoffCreate = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER, userQuestions: { ask: async () => goodAnswer("handoff-form", handoffRoot, "handoff-alert", "custom") }, agent: callerAgent });
	const handoffTeam = await rt.core.getTeam(handoffCreate.team?.id);
	const customWatchRoot = dir("custom-watch-root");
	const customWatch = await runTeamAction({ core: rt.core, args: { action: "create", contextWatch: { thresholdPercent: 65 } }, caller: CALLER, userQuestions: { ask: async () => goodAnswer("custom-watch", customWatchRoot, "handoff-alert") }, agent: callerAgent });
	const customTeam = await rt.core.getTeam(customWatch.team?.id);
	check("v2-create-form-normal: create 无参也走 userQuestions 建队表单（恰 3 问：团队名/teamRoot 无选项自由文本、上下文模式有 compact/handoff-alert 选项；ask 收到 caller agent）；按答卷创建成功（创建者=coordinator、teamRoot 来自表单、compact 默认、contextWatch 不写入）；args 的 team/teamRoot/contextMode 仅作建议（题面 detail 含建议值），答卷覆盖建议（beta-form/beta-root/compact 而非建议值）；模式可自定义文本（handoff-alert→默认 contextWatch{70,\"all\"}）；args 的 contextWatch 在 handoff 表单下生效（65/all）",
		created.ok === true && created.team.name === "alpha-form" && created.team.teamRoot === alphaRoot && alpha.contextMode === "compact" && !("contextWatch" in alpha)
			&& captured.length === 1 && Array.isArray(req?.questions) && req.questions.length === 3 && req.agent === callerAgent
			&& qName !== undefined && qName.options === undefined && qRoot !== undefined && qRoot.options === undefined
			&& JSON.stringify(qMode?.options?.map((o) => o.label)) === JSON.stringify(["compact", "handoff-alert"])
			&& alpha.roles.length === 1 && alpha.roles[0].role === "coordinator" && alpha.roles[0].current === CALLER
			&& beta.ok === true && betaTeam.name === "beta-form" && betaTeam.teamRoot === betaRoot && betaTeam.contextMode === "compact" && betaReqText.includes(suggestedName) && betaReqText.includes(suggestedRoot) && betaReqText.includes("handoff-alert")
			&& handoffCreate.ok === true && handoffTeam.contextMode === "handoff-alert" && handoffTeam.contextWatch.thresholdPercent === 70 && handoffTeam.contextWatch.roles === "all"
			&& customWatch.ok === true && customTeam.contextMode === "handoff-alert" && customTeam.contextWatch.thresholdPercent === 65 && customTeam.contextWatch.roles === "all"
			&& fs.existsSync(rt.dataFile));
}

// ---------------------------------------------------------------------------
// 2) cancel / timeout / abort / no service / thrown ask -> confirmation-denied, zero creation
// ---------------------------------------------------------------------------
{
	const before = fs.readFileSync(rt.dataFile);
	const countBefore = (await rt.core.listTeams()).length;
	const good = () => goodAnswer("ghost-form", dir("ghost-root"), "compact");
	const noService = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER });
	const noAsk = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER, userQuestions: {}, agent: callerAgent });
	const asksThrow = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER, userQuestions: { ask: async () => { throw Object.assign(new Error("ASK_CANCELLED"), { code: "ASK_CANCELLED" }); } }, agent: callerAgent });
	// timeout: answerer ignores abort and resolves the good answer after 30ms; timeout is 8ms
	let lateResolved = false;
	const timeoutResult = await runTeamAction({
		core: rt.core, args: { action: "create" }, caller: CALLER, agent: callerAgent, timeoutMs: 8,
		userQuestions: { ask: (request) => new Promise((resolve) => { setTimeout(() => { lateResolved = true; resolve(goodAnswer("ghost-form", dir("ghost-root"), "compact")); }, 30); }) },
	});
	await new Promise((resolve) => setTimeout(resolve, 45));
	// abort while answerer ignores abort and answers at 30ms
	const controller = new AbortController();
	const abortTimer = setTimeout(() => controller.abort(), 5);
	const aborted = await runTeamAction({
		core: rt.core, args: { action: "create" }, caller: CALLER, agent: callerAgent, signal: controller.signal, timeoutMs: 1000,
		userQuestions: { ask: () => new Promise((resolve) => { setTimeout(() => resolve(goodAnswer("ghost-form", dir("ghost-root"), "compact")), 30); }) },
	});
	clearTimeout(abortTimer);
	const after = fs.readFileSync(rt.dataFile);
	check("v2-create-form-cancel-timeout: 无 userQuestions/缺 ask/ask 抛 ASK_CANCELLED → confirmation-denied；独立超时（8ms，答卷 30ms 迟到）→ confirmation-denied 且迟到答案被忽略；调用方 signal abort（答卷 30ms 迟到）→ confirmation-denied；以上全部零创建（teams-v2 文件字节不变、团队数不变；迟到后等待 45ms 仍不创建）",
		noService.ok === false && noService.error?.code === "confirmation-denied" && noAsk.ok === false && noAsk.error?.code === "confirmation-denied"
			&& asksThrow.ok === false && asksThrow.error?.code === "confirmation-denied" && timeoutResult.ok === false && timeoutResult.error?.code === "confirmation-denied"
			&& aborted.ok === false && aborted.error?.code === "confirmation-denied" && lateResolved === true
			&& fs.readFileSync(rt.dataFile).equals(before) && (await rt.core.listTeams()).length === countBefore);
}

// ---------------------------------------------------------------------------
// 3) strict answer parsing / invalid values -> rejection, zero creation
// ---------------------------------------------------------------------------
{
	const before = fs.readFileSync(rt.dataFile);
	const countBefore = (await rt.core.listTeams()).length;
	const base = () => goodAnswer("strict-form", dir("strict-root"), "compact");
	const variant = (mutate) => { const a = base(); mutate(a); return a; };
	const cases = [
		[{}, "confirmation-denied"],
		[{ answers: [] }, "confirmation-denied"],
		[variant((a) => { a.answers = a.answers.filter((x) => x.id !== TEAM_CREATE_FORM_IDS.contextMode); }), "confirmation-denied"],
		[variant((a) => { a.answers[0].id = "other-question"; }), "confirmation-denied"],
		[variant((a) => { a.answers[2].id = TEAM_CREATE_FORM_IDS.name; }), "confirmation-denied"],
		[variant((a) => { a.answers[0].selected = "not-array"; }), "confirmation-denied"],
		[variant((a) => { a.answers[0].custom = 42; }), "confirmation-denied"],
		[variant((a) => { a.answers[0] = { id: TEAM_CREATE_FORM_IDS.name, selected: ["strict-form"] }; }), "invalid-args"],
		[variant((a) => { a.answers[0].custom = "   "; }), "invalid-args"],
		[variant((a) => { a.answers[1].custom = "  "; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["weird"] }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "handoff-alert"] }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: [], custom: "weird" }; }), "invalid-args"],
		[variant((a) => { a.answers[0].custom = "Bad Name"; }), "invalid-team-name"],
		[variant((a) => { a.answers[1].custom = "relative/root"; }), "invalid-team-root"],
		[variant((a) => { a.answers.push({ id: "extra-question", selected: [] }); }), "confirmation-denied"],
		[variant((a) => { a.answers.push({ id: TEAM_CREATE_FORM_IDS.name, selected: [], custom: "extra-name" }); }), "confirmation-denied"],
	];
	const results = [];
	for (const [answer, expected] of cases) {
		const result = await runTeamAction({ core: rt.core, args: { action: "create" }, caller: CALLER, agent: callerAgent, userQuestions: { ask: async () => answer } });
		results.push({ ok: result.ok === false && result.error?.code === expected, got: result.error?.code, expected });
	}
	// handoff-attempt with contextWatch on a compact answer -> invalid-context-watch, zero creation
	const watchConflict = await runTeamAction({ core: rt.core, args: { action: "create", contextWatch: { thresholdPercent: 70 } }, caller: CALLER, agent: callerAgent, userQuestions: { ask: async () => goodAnswer("strict-watch", dir("strict-watch-root"), "compact") } });
	const after = fs.readFileSync(rt.dataFile);
	const parsedCustom = parseTeamCreateFormAnswer(goodAnswer("parsed-form", "D:\\parsed-root", "handoff-alert", "custom"));
	check("v2-create-form-strict-answers: 异常答卷全部拒绝且零创建——缺 answers/空/缺题/未知 id/重复 id/selected 非数组/custom 非字符串→confirmation-denied；name 用 selected 或空白/root 空白/模式非法（weird/多选/空+非法 custom）→invalid-args；团队名非法→invalid-team-name；相对 teamRoot→invalid-team-root；compact 答卷 + contextWatch→invalid-context-watch；teams-v2 文件字节与团队数不变；parseTeamCreateFormAnswer 接受 custom 模式覆盖并输出 {name,teamRoot,contextMode}",
		results.every((r) => r.ok) && watchConflict.ok === false && watchConflict.error?.code === "invalid-context-watch"
			&& fs.readFileSync(rt.dataFile).equals(before) && (await rt.core.listTeams()).length === countBefore
			&& parsedCustom.ok === true && parsedCustom.value.name === "parsed-form" && parsedCustom.value.teamRoot === "D:\\parsed-root" && parsedCustom.value.contextMode === "handoff-alert");
}

const failed = checks.filter((entry) => !entry.ok);
for (const entry of failed) console.log(`FAIL: ${entry.label}`);
console.log(`V2 CREATE FORM TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
