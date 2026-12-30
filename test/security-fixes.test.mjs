// t-85 review fixes: B2 (preflight permission before approval + fresh policy under lock),
// B3 (re-validate delivery gates after approval/accounting), S1 (trust changes deferred until
// ledger success). Pure module-level tests with an in-memory policy double and real messaging/task-flow.
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import "../lib/index.js"; // module-level wiring (sessionLabel, textOutput, …) before exercising messaging directly
import { deliverToTarget, prepareDelivery, revalidatePreparedDelivery, commitDelivery } from "../lib/messaging.js";
import { ledgerLockPath } from "../lib/ledger-io.js";
import { runTaskOperation, taskJournalPath } from "../lib/task-flow.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const root = await mkdtemp(path.join(os.tmpdir(), "dsh-agency-security-"));
process.env.DSH_HOME = root;

const SENDER = "session-sender";
const TARGET = "session-target";
const COORD = "session-coord";
const WORKER_A = "session-worker-a";
const WORKER_B = "session-worker-b";

function makePolicy(initial = {}) {
	let view = {
		receiveMode: "ask", pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [],
		teams: [], watchdogs: [], autoWatchdog: false, mode: "sessions",
		sections: { role: true, resources: false }, antiDrift: { ledgerTransitionGate: false },
		...initial,
	};
	let rev = 1;
	return {
		get: () => structuredClone(view),
		peek: () => structuredClone(view),
		snapshot: () => ({ view: structuredClone(view), rev, backend: "memory", health: "ok" }),
		raw: () => view,
		async transact(expectedRev, mutate) {
			if (expectedRev !== undefined && expectedRev !== null && expectedRev !== rev) {
				const error = new Error("revision conflict");
				error.code = "revision-conflict";
				throw error;
			}
			const draft = structuredClone(view);
			mutate(draft);
			view = draft;
			rev += 1;
			return { view: structuredClone(view), rev, backend: "memory", health: "ok" };
		},
		async update(patch) {
			view = { ...view, ...structuredClone(patch) };
			rev += 1;
		},
	};
}

function makeTeam(workspace) {
	return {
		name: "night-shift", workspace, policy: { writer: "coordinator" }, mode: "sessions", createdAt: 1,
		roles: [
			{ role: "coordinator", current: COORD, pending: null, history: [] },
			{ role: "worker-a", current: WORKER_A, pending: null, history: [] },
			{ role: "worker-b", current: WORKER_B, pending: null, history: [] },
		],
	};
}

function makeAgent(id) {
	const agent = {
		id, status: "idle", inbox: [], session: { header: { id, origin: "primary" } },
		followup(message) { agent.inbox.push(message); },
		steer(message) { agent.inbox.push(message); },
	};
	return agent;
}

function makeAgents(ids) {
	const registry = new Map();
	for (const id of ids) registry.set(id, makeAgent(id));
	return registry;
}

function makeQuestions(script) {
	const calls = [];
	const questions = {
		calls,
		async ask(request) {
			const question = request.questions[0];
			calls.push(question.id);
			const step = script.shift() ?? {};
			if (typeof step.mutate === "function") await step.mutate();
			const choice = step.choice ?? question.options[0].label;
			return { answers: [{ selected: [choice] }] };
		},
	};
	return questions;
}

function makeCtx(registry, questions) {
	return {
		agents: { get: (id) => registry.get(id), roots: () => [...registry.values()] },
		sessionQuery: { readTitleSnapshots: async () => [] },
		get: (name) => (name === "userQuestions" ? questions : undefined),
	};
}

const trustSnapshot = (policy) => {
	const view = policy.raw();
	return JSON.stringify({ pairs: view.pairs, rememberTargets: view.rememberTargets, trustedSenders: view.trustedSenders, blockedSenders: view.blockedSenders, blocks: view.blocks });
};
const exists = async (file) => { try { await readFile(file); return true; } catch { return false; } };

try {
	// -----------------------------------------------------------------------
	// B2: unauthorized task operations never reach prepareDelivery (zero dialog / trust / ledger side effects)
	// -----------------------------------------------------------------------
	{
		const workspace = path.join(root, "b2-preflight");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const journalFile = taskJournalPath(team, ledgerFile);

		let prepareCalls = 0;
		const stubPrepare = async () => { prepareCalls += 1; return { kind: "prepared", prepared: {} }; };
		const stubCommit = async () => { prepareCalls += 1; return { outcome: "delivered", text: "不应发生" }; };

		const unauthorizedAssign = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(WORKER_A), exec: {}, payload: "越权", meta: null,
			targetExpr: "team:night-shift/worker-b", task: { op: "assign", team: "night-shift", key: "bad-1" },
			prepareDelivery: stubPrepare, commitDelivery: stubCommit,
		});
		const selfAssign = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(COORD), exec: {}, payload: "自派", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "assign", team: "night-shift", key: "bad-2" },
			prepareDelivery: stubPrepare, commitDelivery: stubCommit,
		});
		check("B2-unauthorized-non-coordinator: 非现任协调者 assign 在进入 prepare 之前被拒（零弹框/零 trust 写入/零台账与 journal）", unauthorizedAssign.ok === false && unauthorizedAssign.error.includes("现任协调者") && selfAssign.ok === false && selfAssign.error.includes("不能把任务指派给自己") && prepareCalls === 0 && !(await exists(ledgerFile)) && !(await exists(journalFile)) && trustSnapshot(policy) === JSON.stringify({ pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [] }));

		// Real approval-capable env to make sure the refusal truly opens no dialog.
		const registry2 = makeAgents([COORD, WORKER_A, WORKER_B]);
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx2 = makeCtx(registry2, questions);
		const realUnauthorized = await runTaskOperation({
			ctx: ctx2, policy, sender: registry2.get(WORKER_A), exec: {}, payload: "越权", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "assign", team: "night-shift", key: "bad-3" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		check("B2-unauthorized-real-prepare: 用真实 prepareDelivery 时未授权 assign 仍然一次 userQuestions.ask 都不调用", realUnauthorized.ok === false && realUnauthorized.error.includes("现任协调者") && questions.calls.length === 0 && !(await exists(ledgerFile)) && !(await exists(journalFile)) && trustSnapshot(policy) === JSON.stringify({ pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [] }));

		// Valid assign via stub delivery, then unauthorized claim / notify from a bystander.
		const okAssign = await runTaskOperation({
			ctx: ctx2, policy, sender: registry2.get(COORD), exec: {}, payload: "正式任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "good-1" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "ok" }),
		});
		const beforeLedger = await readFile(ledgerFile, "utf8");
		const beforeJournal = await readFile(journalFile, "utf8");
		const notAssigneeClaim = await runTaskOperation({
			ctx: ctx2, policy, sender: registry2.get(WORKER_B), exec: {}, payload: "冒充", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const notAssigneeNotify = await runTaskOperation({
			ctx: ctx2, policy, sender: registry2.get(WORKER_B), exec: {}, payload: "越权补发", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "notify", team: "night-shift", id: "t-1", key: "n-bad" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		check("B2-unauthorized-claim-notify: 非被指派者 claim 与非授权 notify 都在 prepare 之前拒绝（零弹框/零台账/零 journal/零 trust 写入）", okAssign.ok === true && notAssigneeClaim.ok === false && notAssigneeClaim.error.includes("只能由被指派会话") && notAssigneeNotify.ok === false && notAssigneeNotify.error.includes("只能由原被指派会话") && questions.calls.length === 0 && (await readFile(ledgerFile, "utf8")) === beforeLedger && (await readFile(journalFile, "utf8")) === beforeJournal && registry2.get(COORD).inbox.length === 0 && trustSnapshot(policy) === JSON.stringify({ pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [] }));

		// Stale team after rotation during approval: coordinator assign must fail at the lock re-check.
		{
			const workspace = path.join(root, "b2-approval-rotation");
			const team = makeTeam(workspace);
			const rotatePolicy = makePolicy({ teams: [team] });
			const rotateRegistry = makeAgents([COORD, WORKER_A, WORKER_B]);
			const coordinatorRole = rotatePolicy.raw().teams[0].roles.find((role) => role.role === "coordinator");
			const rotateQuestions = makeQuestions([{ choice: "发送", mutate: () => { coordinatorRole.current = "session-coord-new"; } }, { choice: "接收" }]);
			const rotateAssign = await runTaskOperation({
				ctx: makeCtx(rotateRegistry, rotateQuestions), policy: rotatePolicy, sender: rotateRegistry.get(COORD), exec: {}, payload: "换届期间", meta: null,
				targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "rot-1" },
				prepareDelivery, commitDelivery, deliverToTarget,
			});
			const rotateLedger = path.join(workspace, "team", "night-shift", "tasks.md");
			check("B2-rotation-during-approval: 审批期间协调者换届 ⇒ 锁内用最新名册复检，旧协调者 assign 被拒（零台账/journal/投递/信任写入）", rotateAssign.ok === false && rotateAssign.error.includes("现任协调者") && rotateQuestions.calls.length === 2 && !(await exists(rotateLedger)) && !(await exists(taskJournalPath(team, rotateLedger))) && rotateRegistry.get(WORKER_A).inbox.length === 0 && trustSnapshot(rotatePolicy) === JSON.stringify({ pairs: [], rememberTargets: [], trustedSenders: [], blockedSenders: [], blocks: [] }));
		}

		// Team deleted/recreated during approval: fresh workspace/path mismatch is refused.
		const deletedWorkspace = path.join(root, "b2-preflight-deleted");
		const delTeam = makeTeam(deletedWorkspace);
		const delPolicy = makePolicy({ teams: [delTeam] });
		const delQuestions = makeQuestions([{ choice: "发送", mutate: () => { delPolicy.raw().teams[0].workspace = path.join(root, "b2-elsewhere"); } }, { choice: "接收" }]);
		const delAssign = await runTaskOperation({
			ctx: makeCtx(registry2, delQuestions), policy: delPolicy, sender: registry2.get(COORD), exec: {}, payload: "删队期间", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "del-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		check("B2-team-recreated-during-approval: 审批期间团队 workspace 变化（删除重建）⇒ 锁内拒绝，不写旧路径、不投递", delAssign.ok === false && delAssign.error.includes("删除或重建") && registry2.get(WORKER_A).inbox.length === 0 && !(await exists(path.join(deletedWorkspace, "team", "night-shift", "tasks.md"))));

		// Claim whose assignee role rotates during approval: old assignee's claim is refused under the lock.
		const rotWorkspace = path.join(root, "b2-assignee-rotation");
		const rotTeam = makeTeam(rotWorkspace);
		const rotPolicy2 = makePolicy({ teams: [rotTeam] });
		const rotRegistry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const assignOk = await runTaskOperation({
			ctx: makeCtx(rotRegistry, makeQuestions([])), policy: rotPolicy2, sender: rotRegistry.get(COORD), exec: {}, payload: "待认领", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "rot-2" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "ok" }),
		});
		const workerRole = rotPolicy2.raw().teams[0].roles.find((role) => role.role === "worker-a");
		const claimScript = makeQuestions([{ choice: "发送", mutate: () => { workerRole.current = "session-worker-new"; } }, { choice: "接收" }]);
		const ledger2 = path.join(rotWorkspace, "team", "night-shift", "tasks.md");
		const before2 = await readFile(ledger2, "utf8");
		const rotatedClaim = await runTaskOperation({
			ctx: makeCtx(rotRegistry, claimScript), policy: rotPolicy2, sender: rotRegistry.get(WORKER_A), exec: {}, payload: "认领", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		check("B2-rotation-during-claim: 指派后角色换届（审批期间）⇒ 旧被指派者 claim 在锁内被判 needs-reassign，原被指派者无权继续写入", assignOk.ok === true && rotatedClaim.ok === false && rotatedClaim.error.includes("needs-reassign") && (await readFile(ledger2, "utf8")) === before2 && rotRegistry.get(COORD).inbox.length === 0);
	}

	// -----------------------------------------------------------------------
	// B3: normal send revalidates every gate after approval; never auto-redirects.
	// -----------------------------------------------------------------------
	// Case: block injected during sender approval
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET]);
		const questions = makeQuestions([{ choice: "发送", mutate: () => { policy.raw().blocks.push({ a: TARGET, b: SENDER, by: TARGET, createdAt: Date.now() }); } }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		check("B3-block-injected: 审批期间新增 blocks 屏蔽 ⇒ revalidate 拒绝发送，目标不收到消息", outcome.outcome === "refused" && outcome.text.includes("已被屏蔽") && registry.get(TARGET).inbox.length === 0);
	}
	// Case: old global blockedSenders injected during approval
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET]);
		const questions = makeQuestions([{ choice: "发送", mutate: () => { policy.raw().blockedSenders.push(SENDER); } }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		check("B3-old-global-block: 审批期间写入旧格式全局 blockedSenders ⇒ revalidate 同样拒绝发送", outcome.outcome === "refused" && outcome.text.includes("已被屏蔽") && registry.get(TARGET).inbox.length === 0);
	}
	// Case: receiveMode -> reject during the receiver dialog (after prepare gates passed)
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET]);
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收", mutate: () => { policy.raw().receiveMode = "reject"; } }]);
		const ctx = makeCtx(registry, questions);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		check("B3-receiveMode-reject: 接收方在审批框里改成 receiveMode=reject ⇒ 批准后又变 reject，revalidate 拒绝发送", outcome.outcome === "refused" && outcome.text.includes("接收策略") && registry.get(TARGET).inbox.length === 0);
	}
	// Case: trusted sender removed during approval
	{
		const policy = makePolicy({ trustedSenders: [SENDER] });
		const registry = makeAgents([SENDER, TARGET]);
		const questions = makeQuestions([{ choice: "发送", mutate: () => { policy.raw().trustedSenders = []; } }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		check("B3-trusted-removed: 审批期间移除 trustedSenders ⇒ 原 trusted 放行依据不再成立，revalidate 拒绝发送", outcome.outcome === "refused" && outcome.text.includes("信任") && registry.get(TARGET).inbox.length === 0);
	}
	// Case: pair expires / is removed after prepare
	{
		const policy = makePolicy({ pairs: [{ a: SENDER, b: TARGET, createdAt: Date.now() - 1000, provisional: true, expiresAt: Date.now() + 60000 }] });
		const registry = makeAgents([SENDER, TARGET]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const first = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		policy.raw().pairs[0].expiresAt = Date.now() - 1;
		const recheck = first.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, first.prepared) : { ok: false, outcome: first };
		const commit = recheck.ok ? commitDelivery(first.prepared) : null;
		check("B3-pair-expired: prepare 后配对到期 ⇒ revalidate 拒绝（不按旧 paired 结论送达、不改投）", first.kind === "prepared" && recheck.ok === false && recheck.outcome.text.includes("配对") && commit === null && registry.get(TARGET).inbox.length === 0);
	}
	// Case: pair removed after prepare (same gate)
	{
		const policy = makePolicy({ pairs: [{ a: SENDER, b: TARGET, createdAt: Date.now() - 1000 }] });
		const registry = makeAgents([SENDER, TARGET]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const first = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		policy.raw().pairs = [];
		const recheck = first.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, first.prepared) : { ok: false, outcome: first };
		check("B3-pair-removed: prepare 后配对被解除 ⇒ revalidate 拒绝发送", first.kind === "prepared" && recheck.ok === false && recheck.outcome.text.includes("配对") && registry.get(TARGET).inbox.length === 0);
	}
	// Case: target agent disposed or replaced after prepare
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET]);
		const ctx = makeCtx(registry, makeQuestions([]));
		// internal notice path skips dialogs; use a paired channel for a dialog-free normal prepare
		policy.raw().pairs.push({ a: SENDER, b: TARGET, createdAt: Date.now() });
		const first = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		registry.delete(TARGET);
		const recheck = first.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, first.prepared) : { ok: false, outcome: first };
		registry.set(TARGET, makeAgent(TARGET));
		const policy2 = makePolicy({ pairs: [{ a: SENDER, b: TARGET, createdAt: Date.now() }] });
		const first2 = await prepareDelivery(ctx, policy2, registry.get(SENDER), {}, TARGET, "hello", null);
		registry.set(TARGET, makeAgent(TARGET));
		const recheck2 = first2.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy2, first2.prepared) : { ok: false, outcome: first2 };
		check("B3-target-disposed-or-replaced: prepare 后目标被 dispose 或替换成新 agent 实例 ⇒ revalidate 拒绝（按实例绑定，而不是只按 id）", first.kind === "prepared" && recheck.ok === false && recheck.outcome.text.includes("目标会话") && first2.kind === "prepared" && recheck2.ok === false && recheck2.outcome.text.includes("目标会话"));
	}
	// Case: sender agent disposed after prepare
	{
		const policy = makePolicy({ pairs: [{ a: SENDER, b: TARGET, createdAt: Date.now() }] });
		const registry = makeAgents([SENDER, TARGET]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const first = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, TARGET, "hello", null);
		registry.delete(SENDER);
		const recheck = first.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, first.prepared) : { ok: false, outcome: first };
		check("B3-sender-disposed: prepare 后发送方 agent 被 dispose ⇒ revalidate 拒绝发送", first.kind === "prepared" && recheck.ok === false && recheck.outcome.text.includes("发送方代理") && registry.get(TARGET).inbox.length === 0);
	}

	// -----------------------------------------------------------------------
	// B3 task send: revalidate after accounting; recorded + delivery refused, never delivered.
	// -----------------------------------------------------------------------
	{
		const workspace = path.join(root, "b3-task");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const assign = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(COORD), exec: {}, payload: "正式任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "b3-a" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "ok" }),
		});
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收", mutate: () => { policy.raw().blocks.push({ a: COORD, b: WORKER_A, by: COORD, createdAt: Date.now() }); } }]);
		const claim = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(WORKER_A), exec: {}, payload: "认领", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const rows = (await readFile(ledgerFile, "utf8")).split("\n").filter((line) => line.trim() !== "");
		check("B3-task-send-blocked-after-accounting: task 发送在记账后复核发现新屏蔽 ⇒ 台账保留 recorded，但 delivery=refused、协调者 inbox 为空、不自动改投", assign.ok === true && claim.ok === true && claim.receipt.ledger === "recorded" && claim.receipt.delivery === "refused" && rows.length === 2 && rows[1].split("|")[3].trim() === "claim" && registry.get(COORD).inbox.length === 0);
	}
	{
		const workspace = path.join(root, "b3-task-dispose");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const assign = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(COORD), exec: {}, payload: "正式任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "b3-d" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "ok" }),
		});
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收", mutate: () => { registry.delete(COORD); } }]);
		const claim = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(WORKER_A), exec: {}, payload: "认领", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const rows = (await readFile(ledgerFile, "utf8")).split("\n").filter((line) => line.trim() !== "");
		check("B3-task-send-disposed-after-accounting: 审批期间协调者 agent 被 dispose ⇒ task 已记账但拒绝送达（recorded + refused），未写入额外行", assign.ok === true && claim.ok === true && claim.receipt.ledger === "recorded" && claim.receipt.delivery === "refused" && rows.length === 2);
	}

	// -----------------------------------------------------------------------
	// S1: trust choices are queued as intents; a later ledger failure leaves policy untouched.
	// -----------------------------------------------------------------------
	const trustChoiceCases = [
		{ name: "remember", choices: ["记住该目标并发送", "接收"], field: "rememberTargets" },
		{ name: "always-receive", choices: ["发送", "总是接收该会话"], field: "trustedSenders" },
		{ name: "pair", choices: ["发送", "配对：双向免确认"], field: "pairs" },
	];
	for (const item of trustChoiceCases) {
		const workspace = path.join(root, `s1-${item.name}`);
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const questions = makeQuestions([
			{ choice: item.choices[0], mutate: async () => {
				await mkdir(path.dirname(ledgerFile), { recursive: true });
				// same seq, different content → structural seq-conflict (the write-stopping issue)
				await writeFile(ledgerFile, [
					"1 | 2026-01-01T00:00:00.000Z | a | plan | t-1 | x",
					"1 | 2026-01-01T00:00:01.000Z | a | plan | t-2 | y",
					"",
				].join("\n"), "utf8");
			} },
			{ choice: item.choices[1] },
		]);
		const result = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(COORD), exec: {}, payload: "任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: `s1-${item.name}` },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const snap = JSON.parse(trustSnapshot(policy));
		check(`S1-${item.name}-ledger-corrupt: 用户选择「${item.choices.join(" → ")}」后台账损坏 ⇒ 操作失败，policy.${item.field} 未变（批准时的信任变更不落盘），零投递`, result.ok === false && result.error.includes("台账损坏") && snap[item.field].length === 0 && registry.get(WORKER_A).inbox.length === 0 && questions.calls.length === 2);
	}
	{
		// Lock busy after approval: trust intents must stay unapplied (ELOCKED path waits ≤3s).
		const workspace = path.join(root, "s1-lock-busy");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const lockFile = ledgerLockPath(ledgerFile);
		const questions = makeQuestions([
			{ choice: "记住该目标并发送", mutate: async () => { await mkdir(path.dirname(lockFile), { recursive: true }); await writeFile(lockFile, JSON.stringify({ pid: 999999 }), "utf8"); } },
			{ choice: "接收" },
		]);
		const result = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(COORD), exec: {}, payload: "任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "s1-busy" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		await rm(lockFile, { force: true });
		const snap = JSON.parse(trustSnapshot(policy));
		check("S1-remember-lock-busy: 选择「记住该目标并发送」后台账锁被占用（ELOCKED）⇒ 操作失败、rememberTargets 仍为空、零投递、无静默持久副作用", result.ok === false && result.error.includes("台账写锁被占用") && snap.rememberTargets.length === 0 && snap.pairs.length === 0 && registry.get(WORKER_A).inbox.length === 0);
	}
} finally {
	delete process.env.DSH_HOME;
	await rm(root, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nSECURITY FIXES TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
