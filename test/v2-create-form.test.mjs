// 0.10.2 Step 3c — team creation form (host userQuestions, neutral ask).
// DSH 0.4.0-rc.1 supports free-text questions: optionless questions are answered
// via answers[].custom (selected:[]), while the mode question offers options
// and also accepts a typed custom override.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createV2Runtime } from "../lib/v2/plugin.js";
import { runTeamAction, TEAM_CREATE_FORM_IDS, parseTeamCreateFormAnswer } from "../lib/v2/team-admin.js";
import { normalizeTeamRoot } from "../lib/v2/team-core.js";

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
	check("v2-create-form-normal: create 无参也走 userQuestions 建队表单（恰 3 问：团队名/teamRoot 无选项自由文本、上下文模式有 compact/handoff-alert 选项；ask 收到 caller agent）；按答卷创建成功（创建者=coordinator、teamRoot 来自表单、compact（按答卷）、contextWatch 不写入）；args 的 team/teamRoot/contextMode 仅作建议（题面 detail 含建议值），答卷覆盖建议（beta-form/beta-root/compact 而非建议值）；模式可自定义文本（handoff-alert→默认 contextWatch{70,\"all\"}）；args 的 contextWatch 在 handoff 表单下生效（65/all）",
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
		// root left blank is no longer invalid when the caller cwd can recommend
		// <cwd>/team/<name> (t-3 addendum); root-without-recommendation is covered
		// by v2-create-form-root-recommendation below.
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["weird"] }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "handoff-alert"] }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "handoff-alert"], custom: "compact" }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["handoff-alert", "compact"], custom: "handoff-alert" }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "compact"], custom: "compact" }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["weird"], custom: "compact" }; }), "invalid-args"],
		[variant((a) => { a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "weird"], custom: "handoff-alert" }; }), "invalid-args"],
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
	// legal single option + legal custom override still accepts the custom value
	const parsedOverrideHandoff = parseTeamCreateFormAnswer((() => { const a = goodAnswer("parsed-override-h", "D:\\parsed-override-h", "compact"); a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact"], custom: "handoff-alert" }; return a; })());
	const parsedOverrideCompact = parseTeamCreateFormAnswer((() => { const a = goodAnswer("parsed-override-c", "D:\\parsed-override-c", "handoff-alert"); a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["handoff-alert"], custom: "compact" }; return a; })());
	// multi-select / unknown selected is rejected even with custom (custom must not short-circuit selected validation)
	const parsedMultiCustom = parseTeamCreateFormAnswer((() => { const a = goodAnswer("parsed-multi-c", "D:\\parsed-multi-c", "compact"); a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["compact", "handoff-alert"], custom: "compact" }; return a; })());
	const parsedUnknownCustom = parseTeamCreateFormAnswer((() => { const a = goodAnswer("parsed-unknown-c", "D:\\parsed-unknown-c", "compact"); a.answers[2] = { id: TEAM_CREATE_FORM_IDS.contextMode, selected: ["weird"], custom: "handoff-alert" }; return a; })());
	// missing question item is NOT a skip (skip = selected=[] item); wording must not say skip does not create
	const missingModeAnswer = goodAnswer("parsed-missing", "D:\\parsed-missing", "compact");
	missingModeAnswer.answers = missingModeAnswer.answers.filter((x) => x.id !== TEAM_CREATE_FORM_IDS.contextMode);
	const parsedMissing = parseTeamCreateFormAnswer(missingModeAnswer);
	check("v2-create-form-strict-answers: 异常答卷全部拒绝且零创建——缺 answers/空/缺题/未知 id/重复 id/selected 非数组/custom 非字符串→confirmation-denied；name 用 selected 或空白/模式非法（weird/多选/空+非法 custom/多选或未知 selected 叠加 custom）→invalid-args；团队名非法→invalid-team-name；相对 teamRoot→invalid-team-root；compact 答卷 + contextWatch→invalid-context-watch；teams-v2 文件字节与团队数不变；parseTeamCreateFormAnswer 接受合法单选+custom 模式覆盖（两个方向）并输出 {name,teamRoot,contextMode}；多选/未知 selected+custom 仍 invalid-args；缺题错误不称“取消/跳过均不创建”（缺题≠跳过）",
		results.every((r) => r.ok) && watchConflict.ok === false && watchConflict.error?.code === "invalid-context-watch"
			&& fs.readFileSync(rt.dataFile).equals(before) && (await rt.core.listTeams()).length === countBefore
			&& parsedCustom.ok === true && parsedCustom.value.name === "parsed-form" && parsedCustom.value.teamRoot === "D:\\parsed-root" && parsedCustom.value.contextMode === "handoff-alert"
			&& parsedOverrideHandoff.ok === true && parsedOverrideHandoff.value.contextMode === "handoff-alert"
			&& parsedOverrideCompact.ok === true && parsedOverrideCompact.value.contextMode === "compact"
			&& parsedMultiCustom.ok === false && parsedMultiCustom.error?.code === "invalid-args"
			&& parsedUnknownCustom.ok === false && parsedUnknownCustom.error?.code === "invalid-args"
			&& parsedMissing.ok === false && parsedMissing.error?.code === "confirmation-denied"
			&& String(parsedMissing.error?.message ?? "").includes("答卷必须包含该题")
			&& !String(parsedMissing.error?.message ?? "").includes("取消/跳过均不创建"));
}

// ---------------------------------------------------------------------------
// 4) t-3: skip/blank question = adopt that question's coordinator suggestion;
//    missing suggestion on a skipped question -> invalid-args, zero creation;
//    duplicate/unknown/mixed/contradictory answers still rejected.
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const caller = "s-skip-caller";
	const callerAgent = makeAgent(caller, "idle"); host.live.set(caller, callerAgent);
	const rt = makeRuntime(host);
	const skipAll = (request) => ({ answers: request.questions.map((q) => ({ id: q.id, selected: [] })) });
	// all three skipped + three suggestions (compact)
	const rootA = dir("skip-root-a");
	const capturedA = [];
	const rAll = await runTeamAction({ core: rt.core, args: { action: "create", team: "skip-all", teamRoot: rootA, contextMode: "compact" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => { capturedA.push(request); return skipAll(request); } } });
	const teamAll = await rt.core.getTeam(rAll.team?.id);
	// all three skipped + handoff-alert suggestion (contextWatch default 70/all)
	const rootB = dir("skip-root-b");
	const rAllHandoff = await runTeamAction({ core: rt.core, args: { action: "create", team: "skip-handoff", teamRoot: rootB, contextMode: "handoff-alert" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => skipAll(request) } });
	const teamHandoff = await rt.core.getTeam(rAllHandoff.team?.id);
	// partial: name typed overrides suggestion; root skipped (blank custom) uses suggestion; mode selected overrides suggestion
	const suggRoot = dir("skip-sugg-root");
	const rPartial = await runTeamAction({ core: rt.core, args: { action: "create", team: "sugg-name", teamRoot: suggRoot, contextMode: "compact" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: request.questions.map((q) => q.id === TEAM_CREATE_FORM_IDS.name ? { id: q.id, selected: [], custom: "typed-name" } : q.id === TEAM_CREATE_FORM_IDS.teamRoot ? { id: q.id, selected: [], custom: "   " } : { id: q.id, selected: ["handoff-alert"] }) }) } });
	const teamPartial = await rt.core.getTeam(rPartial.team?.id);
	const countBeforeFailures = (await rt.core.listTeams()).length;
	const bytesBeforeFailures = fs.readFileSync(rt.dataFile);
	// skipped without suggestions -> invalid-args, zero creation
	const rNoSugg = await runTeamAction({ core: rt.core, args: { action: "create" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => skipAll(request) } });
	// root skipped with no teamRoot suggestion AND no caller cwd to derive from
	const noCwdAgent = makeAgent("s-skip-nocwd", "idle");
	delete noCwdAgent.session.header.cwd;
	let noRootAsks = 0;
	const rNoRoot = await runTeamAction({ core: rt.core, args: { action: "create", team: "only-name", contextMode: "compact" }, caller, agent: noCwdAgent, userQuestions: { ask: async (request) => { noRootAsks += 1; return { answers: request.questions.map((q) => q.id === TEAM_CREATE_FORM_IDS.name ? { id: q.id, selected: [], custom: "only-name" } : { id: q.id, selected: [] }) }; } } });
	const onlyRoot = dir("only-name-root-dir");
	const rNoMode = await runTeamAction({ core: rt.core, args: { action: "create", team: "only-name-root", teamRoot: onlyRoot }, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: request.questions.map((q) => q.id === TEAM_CREATE_FORM_IDS.name ? { id: q.id, selected: [], custom: "only-name-root" } : q.id === TEAM_CREATE_FORM_IDS.teamRoot ? { id: q.id, selected: [], custom: onlyRoot } : { id: q.id, selected: [] }) }) } });
	// strict answer contracts survive skip support, even with full suggestions
	const baseArgs = { action: "create", team: "dup-skip", teamRoot: dir("dup-skip-root"), contextMode: "compact" };
	const rDup = await runTeamAction({ core: rt.core, args: baseArgs, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: [...request.questions.map((q) => ({ id: q.id, selected: [] })), { id: request.questions[0].id, selected: [], custom: "dup" }] }) } });
	const rMixed = await runTeamAction({ core: rt.core, args: { ...baseArgs, team: "mixed-skip" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: [...request.questions.map((q) => ({ id: q.id, selected: [] })), { id: "extra-question", selected: [] }] }) } });
	const rConflict = await runTeamAction({ core: rt.core, args: { ...baseArgs, team: "conflict-skip" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: request.questions.map((q) => q.id === TEAM_CREATE_FORM_IDS.name ? { id: q.id, selected: ["skip-all"], custom: "typed-name" } : { id: q.id, selected: [] }) }) } });
	const countAfterFailures = (await rt.core.listTeams()).length;
	const bytesAfterFailures = fs.readFileSync(rt.dataFile);
	const detailsText = (capturedA[0]?.questions ?? []).map((q) => q.detail ?? "").join("\n");
	const capturedModeQuestion = (capturedA[0]?.questions ?? []).find((q) => q.id === TEAM_CREATE_FORM_IDS.contextMode);
	check("v2-create-form-skip-suggestions: 建队三问留空/跳过=采用该题建议值——三题全跳过+三建议齐全（compact / handoff-alert）均按建议建队成功（teamRoot/contextMode/coordinator 正确；handoff 默认 contextWatch 70/all）；部分手填覆盖建议：name 手填 typed-name 覆盖 sugg-name、teamRoot 留空（空白 custom）用建议 root、mode 选 handoff-alert 覆盖 compact；三题 detail 均含「留空/跳过则使用建议值；没有建议值请填写」；跳过但缺建议值（全缺 / 缺 teamRoot / 缺 contextMode）→ invalid-args 零创建（mode 不默认 compact）；重复项/混入未知项→confirmation-denied、name selected 非空+手填矛盾→invalid-args，均零创建（teams-v2 字节与团队数不变）",
		rAll.ok === true && teamAll !== null && teamAll.name === "skip-all" && teamAll.teamRoot === rootA && teamAll.contextMode === "compact" && teamAll.roles.find((r) => r.role === "coordinator").current === caller
			&& capturedA.length === 1 && capturedA[0].questions.length === 3
			&& (capturedA[0].questions ?? []).every((q) => String(q.detail ?? "").includes("留空/跳过则使用建议值；没有建议值请填写"))
			&& detailsText.includes("skip-all") && detailsText.includes(rootA) && detailsText.includes("compact")
			&& capturedModeQuestion !== undefined && String(capturedModeQuestion.detail ?? "").includes("不会默认 compact")
			&& !String(capturedModeQuestion.detail ?? "").includes("compact：不监控上下文水位（默认）")
			&& (capturedModeQuestion.options ?? []).every((o) => !String(o.description ?? "").includes("（默认）"))
			&& rAllHandoff.ok === true && teamHandoff !== null && teamHandoff.contextMode === "handoff-alert" && teamHandoff.contextWatch.thresholdPercent === 70 && teamHandoff.contextWatch.roles === "all"
			&& rPartial.ok === true && teamPartial !== null && teamPartial.name === "typed-name" && teamPartial.teamRoot === suggRoot && teamPartial.contextMode === "handoff-alert"
			&& rNoSugg.ok === false && rNoSugg.error?.code === "invalid-args" && rNoRoot.ok === false && rNoRoot.error?.code === "invalid-args" && noRootAsks === 0
			&& rNoMode.ok === false && rNoMode.error?.code === "invalid-args" && String(rNoMode.error?.message ?? "").includes("不默认 compact")
			&& rDup.ok === false && rDup.error?.code === "confirmation-denied" && rMixed.ok === false && rMixed.error?.code === "confirmation-denied"
			&& rConflict.ok === false && rConflict.error?.code === "invalid-args"
			&& countBeforeFailures === 3 && countAfterFailures === 3 && bytesAfterFailures.equals(bytesBeforeFailures));
}

// ---------------------------------------------------------------------------
// 5) t-3 addendum: teamRoot must ALWAYS carry a recommendation. args teamRoot
//    suggestion wins; otherwise derive <caller session.header.cwd>/team/<final
//    team name> (typed name wins over the name suggestion). No cwd AND no
//    suggestion -> invalid-args BEFORE opening the form (ask 0, zero creation).
// ---------------------------------------------------------------------------
{
	const host = makeHost();
	const caller = "s-rec-caller";
	const callerAgent = makeAgent(caller, "idle"); host.live.set(caller, callerAgent);
	const rt = makeRuntime(host);
	const skipAll = (request) => ({ answers: request.questions.map((q) => ({ id: q.id, selected: [] })) });

	// (a) no teamRoot suggestion + name suggestion "auto-root" + cwd => derived root
	const capturedAuto = [];
	const rAuto = await runTeamAction({ core: rt.core, args: { action: "create", team: "auto-root", contextMode: "compact" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => { capturedAuto.push(request); return skipAll(request); } } });
	const teamAuto = await rt.core.getTeam(rAuto.team?.id);
	const expectedAuto = normalizeTeamRoot(path.join(ROOT, "team", "auto-root")).path;
	const autoRootDetail = capturedAuto[0]?.questions?.find((q) => q.id === TEAM_CREATE_FORM_IDS.teamRoot)?.detail ?? "";
	const expectedAutoDetail = path.join(ROOT, "team", "<你填写的团队名>");

	// (b) no name suggestion: typed name + skip root => <cwd>/team/<typed name>
	const rTyped = await runTeamAction({ core: rt.core, args: { action: "create" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => ({ answers: request.questions.map((q) => q.id === TEAM_CREATE_FORM_IDS.name ? { id: q.id, selected: [], custom: "typed-auto" } : q.id === TEAM_CREATE_FORM_IDS.teamRoot ? { id: q.id, selected: [] } : { id: q.id, selected: ["compact"] }) }) } });
	const teamTyped = await rt.core.getTeam(rTyped.team?.id);
	const expectedTyped = normalizeTeamRoot(path.join(ROOT, "team", "typed-auto")).path;

	// (c) no cwd and no teamRoot suggestion => invalid-args BEFORE the form (ask 0)
	const noCwdAgent = makeAgent("s-rec-nocwd", "idle"); delete noCwdAgent.session.header.cwd;
	let noCwdAsks = 0, noCwdNoNameAsks = 0, relCwdAsks = 0;
	const rNoCwd = await runTeamAction({ core: rt.core, args: { action: "create", team: "no-cwd-name", contextMode: "compact" }, caller, agent: noCwdAgent, userQuestions: { ask: async (request) => { noCwdAsks += 1; return skipAll(request); } } });
	const rNoCwdNoName = await runTeamAction({ core: rt.core, args: { action: "create", contextMode: "compact" }, caller, agent: noCwdAgent, userQuestions: { ask: async (request) => { noCwdNoNameAsks += 1; return skipAll(request); } } });
	const relCwdAgent = makeAgent("s-rec-relcwd", "idle"); relCwdAgent.session.header.cwd = "relative/cwd";
	const rRelCwd = await runTeamAction({ core: rt.core, args: { action: "create", team: "rel-cwd-name", contextMode: "compact" }, caller, agent: relCwdAgent, userQuestions: { ask: async (request) => { relCwdAsks += 1; return skipAll(request); } } });
	// agent missing entirely also yields no recommendation -> invalid-args, ask 0
	const rNoAgent = await runTeamAction({ core: rt.core, args: { action: "create", team: "no-agent-name", contextMode: "compact" }, caller, userQuestions: { ask: async (request) => { relCwdAsks += 1; return skipAll(request); } } });

	// (d) args teamRoot suggestion wins over cwd derivation
	const explicitRoot = dir("explicit-rec-root");
	const rExplicit = await runTeamAction({ core: rt.core, args: { action: "create", team: "explicit-root", teamRoot: explicitRoot, contextMode: "compact" }, caller, agent: callerAgent, userQuestions: { ask: async (request) => skipAll(request) } });
	const teamExplicit = await rt.core.getTeam(rExplicit.team?.id);
	const expectedExplicit = normalizeTeamRoot(explicitRoot).path;

	const teamCount = (await rt.core.listTeams()).length;
	const allSkipHints = (capturedAuto[0]?.questions ?? []).every((q) => String(q.detail ?? "").includes("留空/跳过则使用建议值；没有建议值请填写"));
	check("v2-create-form-root-recommendation: teamRoot 恒有推荐值——未传 teamRoot 建议+name 建议+caller cwd → root 题 detail 展示自动推导 <cwd>/team/<你填写的团队名> 与“留空”，三题全跳过按 <cwd>/team/<name 建议> 建队成功；无 name 建议、手填 typed-auto + skip root（mode 选 compact）→ <cwd>/team/typed-auto；args teamRoot 建议优先于 cwd 推导（全跳过存 args 根）；无 cwd（缺失/相对路径/无 agent）且无 teamRoot 建议 → 弹表单前 invalid-args（ask 0 次）零创建；成功团队恰 3 个",
		rAuto.ok === true && teamAuto !== null && teamAuto.name === "auto-root" && teamAuto.teamRoot === expectedAuto && teamAuto.contextMode === "compact"
			&& capturedAuto.length === 1 && capturedAuto[0].agent === callerAgent && allSkipHints === true
			&& autoRootDetail.includes(expectedAutoDetail) && autoRootDetail.includes("留空") && autoRootDetail.includes("团队名建议值")
			&& rTyped.ok === true && teamTyped !== null && teamTyped.name === "typed-auto" && teamTyped.teamRoot === expectedTyped && teamTyped.contextMode === "compact"
			&& rNoCwd.ok === false && rNoCwd.error?.code === "invalid-args" && noCwdAsks === 0 && String(rNoCwd.error?.message ?? "").includes("未弹出表单")
			&& rNoCwdNoName.ok === false && rNoCwdNoName.error?.code === "invalid-args" && noCwdNoNameAsks === 0
			&& rRelCwd.ok === false && rRelCwd.error?.code === "invalid-args" && relCwdAsks === 0
			&& rNoAgent.ok === false && rNoAgent.error?.code === "invalid-args" && relCwdAsks === 0
			&& rExplicit.ok === true && teamExplicit !== null && teamExplicit.name === "explicit-root" && teamExplicit.teamRoot === expectedExplicit
			&& teamCount === 3);
}

const failed = checks.filter((entry) => !entry.ok);
for (const entry of failed) console.log(`FAIL: ${entry.label}`);
console.log(`V2 CREATE FORM TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
