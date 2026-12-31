// t-85 review fixes: B2 (preflight permission before approval + fresh policy under lock),
// B3 (re-validate delivery gates after approval/accounting), S1 (trust changes deferred until
// ledger success). Pure module-level tests with an in-memory policy double and real messaging/task-flow.
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import "../lib/index.js"; // module-level wiring (sessionLabel, textOutput, …) before exercising messaging directly
import { deliverToTarget, prepareDelivery, revalidatePreparedDelivery, commitDelivery, fanout, settleFirstContactAfterDelivery } from "../lib/messaging.js";
import { resolveAddress, resolveTargetList } from "../lib/addressing.js";
import { ledgerLockPath } from "../lib/ledger-io.js";
import { runTaskOperation, taskJournalPath } from "../lib/task-flow.js";
import { createLifecycle } from "../lib/lifecycle.js";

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
		authoritativeSnapshot: () => ({ view: structuredClone(view), rev, backend: "memory", health: "ok" }),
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

	// -----------------------------------------------------------------------
	// B3-R: address/tenure binding captured in prepared and revalidated after approval
	// -----------------------------------------------------------------------
	{
		const workspace = path.join(root, "b3r-role");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B]);
		const newcomer = makeAgent("session-worker-new");
		registry.set("session-worker-new", newcomer);
		const resolved = resolveAddress("team:night-shift/worker-a", policy.get().teams, SENDER, { allowBroadcast: false });
		const binding = resolved.rows[0]?.binding;
		const fingerprintQuestions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const preparedOnly = await prepareDelivery(makeCtx(registry, fingerprintQuestions), policy, registry.get(SENDER), {}, WORKER_A, "fp", null, { addressBinding: binding });
		const fingerprint = preparedOnly.kind === "prepared" ? preparedOnly.prepared.addressBinding : null;
		const questions = makeQuestions([
			{ choice: "发送", mutate: () => { policy.raw().teams[0].roles.find((role) => role.role === "worker-a").current = "session-worker-new"; } },
			{ choice: "接收" },
		]);
		const outcome = await deliverToTarget(makeCtx(registry, questions), policy, registry.get(SENDER), {}, WORKER_A, "hello", null, { addressBinding: binding });
		check("B3-R-role-holder: prepared 带地址/team+role/持有者/teamCreatedAt/workspace 指纹；team:<队>/<角色> 普通 send 在审批期间换人 ⇒ 拒绝原发送，旧持有人与新持有人都不收到", binding?.kind === "team-role" && binding.team === "night-shift" && binding.role === "worker-a" && binding.holder === WORKER_A && binding.teamCreatedAt === team.createdAt && binding.workspace === workspace && JSON.stringify(fingerprint) === JSON.stringify(binding) && outcome.outcome === "refused" && outcome.text.includes("现任") && registry.get(WORKER_A).inbox.length === 0 && newcomer.inbox.length === 0);
	}
	{
		// Team deleted during approval
		const workspace = path.join(root, "b3r-team-deleted");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([SENDER, WORKER_A]);
		const binding = resolveAddress("team:night-shift/worker-a", policy.get().teams, SENDER, { allowBroadcast: false }).rows[0].binding;
		const questions = makeQuestions([{ choice: "发送", mutate: () => { policy.raw().teams = []; } }, { choice: "接收" }]);
		const outcome = await deliverToTarget(makeCtx(registry, questions), policy, registry.get(SENDER), {}, WORKER_A, "hello", null, { addressBinding: binding });
		check("B3-R-team-deleted: 审批期间团队被删除 ⇒ revalidate 重新解析失败，拒绝原发送、不投旧持有人、不自动改投", outcome.outcome === "refused" && outcome.text.includes("无法解析") && registry.get(WORKER_A).inbox.length === 0);
	}
	{
		// Team recreated / workspace changed during approval (same name + holder, different workspace/createdAt)
		const workspace = path.join(root, "b3r-team-workspace");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([SENDER, WORKER_A]);
		const binding = resolveAddress("team:night-shift/worker-a", policy.get().teams, SENDER, { allowBroadcast: false }).rows[0].binding;
		const questions = makeQuestions([{ choice: "发送", mutate: () => { policy.raw().teams[0].workspace = path.join(root, "b3r-elsewhere"); } }, { choice: "接收" }]);
		const outcome = await deliverToTarget(makeCtx(registry, questions), policy, registry.get(SENDER), {}, WORKER_A, "hello", null, { addressBinding: binding });
		check("B3-R-team-rebuilt: 审批期间团队 workspace 变化（删除重建/迁移）⇒ revalidate 判 team 指纹不一致，拒绝原发送", outcome.outcome === "refused" && outcome.text.includes("workspace") && registry.get(WORKER_A).inbox.length === 0);
	}
	{
		// Fanout: second target's role is rotated while the first target's dialog is open.
		const workspace = path.join(root, "b3r-fanout");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B]);
		const newcomerB = makeAgent("session-worker-new-b");
		registry.set("session-worker-new-b", newcomerB);
		const resolved = resolveTargetList(["team:night-shift/worker-a", "team:night-shift/worker-b"], policy.get().teams, SENDER);
		const questions = makeQuestions([
			{ choice: "发送" },
			{ choice: "接收", mutate: () => { policy.raw().teams[0].roles.find((role) => role.role === "worker-b").current = "session-worker-new-b"; } },
			{ choice: "发送" },
			{ choice: "接收" },
		]);
		const report = await fanout(makeCtx(registry, questions), policy, registry.get(SENDER), {}, { rows: resolved.rows, duplicates: 0, meta: null, payload: "hello" });
		check("B3-R-fanout: fanout 逐目标串行审批；首个目标审批期间第二个目标角色换人 ⇒ 第二个目标 refused，不投旧/新持有人，第一个目标不受影响", report.results.length === 2 && report.results[0].outcome === "delivered" && report.results[1].outcome === "refused" && report.results[1].text.includes("现任") && registry.get(WORKER_B).inbox.length === 0 && newcomerB.inbox.length === 0 && registry.get(WORKER_A).inbox.length === 1);
	}
	{
		// Task path: rotation happens while applyTrustChanges writes (during the trust transact).
		const workspace = path.join(root, "b3r-task-trust-apply");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		const assign = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(COORD), exec: {}, payload: "正式任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "b3r-a" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "ok" }),
		});
		const baseTransact = policy.transact.bind(policy);
		let rotateOnTransact = false;
		policy.transact = async (expectedRev, mutate) => {
			const result = await baseTransact(expectedRev, mutate);
			if (rotateOnTransact) {
				rotateOnTransact = false;
				policy.raw().teams[0].roles.find((role) => role.role === "coordinator").current = "session-coord-new";
			}
			return result;
		};
		rotateOnTransact = true;
		const questions = makeQuestions([{ choice: "记住该目标并发送" }, { choice: "接收" }]);
		const claim = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(WORKER_A), exec: {}, payload: "认领", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const rows = (await readFile(ledgerFile, "utf8")).split("\n").filter((line) => line.trim() !== "");
		check("B3-R-task-applyTrust-rotation: task 在 applyTrustChanges 期间（文件锁/写盘窗口）协调者换届 ⇒ 发送前再跑 validateTaskAction，记 recorded+delivery=refused，旧协调者不收到", assign.ok === true && claim.ok === true && claim.receipt.ledger === "recorded" && claim.receipt.delivery === "refused" && claim.receipt.reason.includes("当前协调者") && rows.length === 2 && registry.get(COORD).inbox.length === 0);
	}

	// -----------------------------------------------------------------------
	// R2-1: idempotent retry returns the old receipt even after rotation/state change
	// -----------------------------------------------------------------------
	{
		const workspace = path.join(root, "r2-1-assign");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const delivered = async () => ({ outcome: "delivered", text: "ok" });
		const runAssign = (payload, key) => runTaskOperation({
			ctx, policy, sender: registry.get(COORD), exec: {}, payload, meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key }, deliverToTarget: delivered,
		});
		const first = await runAssign("任务", "r21-a");
		policy.raw().teams[0].roles.find((role) => role.role === "coordinator").current = "session-coord-new";
		const duplicate = await runAssign("任务", "r21-a");
		const conflict = await runAssign("不同内容", "r21-a");
		check("R2-1-assign-retry: assign 成功后协调者换届，同 key 同内容重试仍返回 duplicate=true 旧回执（不再被权限预检遮蔽）；不同内容仍报幂等键冲突", first.ok === true && first.receipt.id === "t-1" && duplicate.ok === true && duplicate.receipt.duplicate === true && duplicate.receipt.id === "t-1" && duplicate.receipt.delivery === "delivered" && conflict.ok === false && conflict.error.includes("幂等键冲突"));
	}
	{
		const workspace = path.join(root, "r2-1-unknown");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const unknown = await runTaskOperation({
			ctx, policy, sender: registry.get(COORD), exec: {}, payload: "可能中断", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "r21-u" },
			deliverToTarget: async () => { throw new Error("socket closed"); },
		});
		policy.raw().teams[0].roles.find((role) => role.role === "coordinator").current = "session-coord-new";
		const retry = await runTaskOperation({
			ctx, policy, sender: registry.get(COORD), exec: {}, payload: "可能中断", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "r21-u" },
			deliverToTarget: async () => ({ outcome: "delivered", text: "不应发生" }),
		});
		check("R2-1-unknown-retry: assign 送达 unknown 后协调者换届，同 key 同内容重试返回 duplicate=true + delivery=unknown 的旧回执，不重投", unknown.ok === true && unknown.receipt.ledger === "recorded" && unknown.receipt.delivery === "unknown" && retry.ok === true && retry.receipt.duplicate === true && retry.receipt.id === "t-1" && retry.receipt.delivery === "unknown");
	}
	{
		const workspace = path.join(root, "r2-1-claim");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const ctx = makeCtx(registry, makeQuestions([]));
		const delivered = async () => ({ outcome: "delivered", text: "ok" });
		const assign = await runTaskOperation({
			ctx, policy, sender: registry.get(COORD), exec: {}, payload: "任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "r21-ca" }, deliverToTarget: delivered,
		});
		const runClaim = () => runTaskOperation({
			ctx, policy, sender: registry.get(WORKER_A), exec: {}, payload: "认领", meta: null,
			targetExpr: "team:night-shift/coordinator", task: { op: "claim", team: "night-shift", id: "t-1", key: "r21-c" }, deliverToTarget: delivered,
		});
		const first = await runClaim();
		policy.raw().teams[0].roles.find((role) => role.role === "worker-a").current = "session-worker-new";
		const duplicate = await runClaim();
		check("R2-1-claim-retry: claim 成功后职责角色换届，同 key 同内容重试仍返回 duplicate=true 旧回执（不报 needs-reassign）", assign.ok === true && first.ok === true && first.receipt.delivery === "delivered" && duplicate.ok === true && duplicate.receipt.duplicate === true && duplicate.receipt.id === "t-1" && duplicate.receipt.delivery === "delivered");
	}

	// -----------------------------------------------------------------------
	// R2-5: task-flow reads the authoritative policy snapshot, not the cached peek()
	// -----------------------------------------------------------------------
	{
		const workspace = path.join(root, "r2-5-health");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		policy.authoritativeSnapshot = () => ({ view: policy.get(), rev: null, backend: "file", health: "revision-conflict" });
		let prepareCalls = 0;
		const result = await runTaskOperation({
			ctx: makeCtx(registry, makeQuestions([])), policy, sender: registry.get(COORD), exec: {}, payload: "任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "r25-h" },
			prepareDelivery: async () => { prepareCalls += 1; return { kind: "prepared", prepared: {} }; },
			commitDelivery: async () => ({ outcome: "delivered", text: "不应发生" }),
		});
		check("R2-5-health: authoritativeSnapshot 返回 health=revision-conflict ⇒ task 预检 fail-closed（不发弹框/不建账）", result.ok === false && result.error.includes("策略当前不可用/待核对") && prepareCalls === 0 && !(await exists(path.join(workspace, "team", "night-shift", "tasks.md"))) && !(await exists(taskJournalPath(team, path.join(workspace, "team", "night-shift", "tasks.md")))));
	}
	{
		const workspace = path.join(root, "r2-5-lock");
		const team = makeTeam(workspace);
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B]);
		const oldView = policy.get();
		const newView = structuredClone(oldView);
		newView.teams[0].roles.find((role) => role.role === "coordinator").current = "session-coord-new";
		let snapshots = 0;
		policy.authoritativeSnapshot = () => {
			snapshots += 1;
			return { view: snapshots >= 3 ? structuredClone(newView) : structuredClone(oldView), rev: snapshots, backend: "file", health: "ok" };
		};
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const result = await runTaskOperation({
			ctx: makeCtx(registry, questions), policy, sender: registry.get(COORD), exec: {}, payload: "任务", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "r25-l" },
			prepareDelivery, commitDelivery, deliverToTarget,
		});
		const ledgerFile = path.join(workspace, "team", "night-shift", "tasks.md");
		check("R2-5-lock-recheck: 预检后另一写端改名册（authoritativeSnapshot 第 3 次读返回新协调者）⇒ 锁内复检拒绝旧协调者，零台账/journal/投递", result.ok === false && result.error.includes("现任协调者") && snapshots >= 3 && questions.calls.length === 2 && !(await exists(ledgerFile)) && !(await exists(taskJournalPath(team, ledgerFile))) && registry.get(WORKER_A).inbox.length === 0);
	}

	// -----------------------------------------------------------------------
	// t-93: one-time firstContact permission for a resident created by the sender
	// -----------------------------------------------------------------------
	const RESIDENT = "team-agency-resident-4ef00824-d1b8-44db-bc0c-0063d2538df2";
	const fcState = (overrides = {}) => ({ residentId: RESIDENT, from: SENDER, remaining: 1, desired: "active", reserved: null, reserveCalls: 0, finalizeCalls: 0, releaseCalls: 0, failReserve: false, failFinalize: false, finalizeDelayMs: 0, ...overrides });
	const attachFirstContact = (ctx, policy, state) => {
		const lifecycle = createLifecycle(ctx, { policy });
		lifecycle.assertDeliverable = () => undefined;
		lifecycle.firstContactFor = (id, senderId) => state.desired === "active" && id === state.residentId && senderId === state.from && state.remaining === 1 && state.reserved === null;
		lifecycle.firstContactReservedFor = (id, senderId, token) => state.desired === "active" && id === state.residentId && senderId === state.from && state.remaining === 1 && state.reserved === token;
		lifecycle.reserveFirstContact = async (id, senderId, token) => {
			if (!(state.desired === "active" && id === state.residentId && senderId === state.from && state.remaining === 1 && state.reserved === null)) return { reserved: false, code: "first-contact-unavailable" };
			if (state.failReserve) return { reserved: false, code: "locked" };
			state.reserved = token;
			state.reserveCalls += 1;
			return { reserved: true };
		};
		lifecycle.finalizeFirstContact = async (id, senderId, token) => {
			if (state.finalizeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.finalizeDelayMs));
			if (!(state.desired === "active" && id === state.residentId && senderId === state.from && state.remaining === 1 && state.reserved === token)) return { finalized: false, code: "first-contact-reservation-mismatch" };
			if (state.failFinalize) return { finalized: false, code: "ELOCKED" };
			state.remaining = 0;
			state.reserved = null;
			state.finalizeCalls += 1;
			return { finalized: true };
		};
		lifecycle.releaseFirstContact = async (id, senderId, token) => {
			if (state.reserved !== token) return { released: false, code: "first-contact-reservation-mismatch" };
			state.reserved = null;
			state.releaseCalls += 1;
			return { released: true };
		};
		return lifecycle;
	};
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "first", null);
		const trust = JSON.parse(trustSnapshot(policy));
		check("t-93-first-contact-delivered: 创建者首发命中 firstContact ⇒ 跳过 sender/receiver 两个确认框直达，delivered 后原子消耗（remaining 1→0），不建立 pair/rememberTargets/trustedSenders", outcome.outcome === "delivered" && questions.calls.length === 0 && state.remaining === 0 && state.finalizeCalls === 1 && registry.get(RESIDENT).inbox.length === 1 && trust.pairs.length === 0 && trust.rememberTargets.length === 0 && trust.trustedSenders.length === 0);
		// Second message from the same creator falls back to normal confirmation gates.
		const secondQuestions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx2 = makeCtx(registry, secondQuestions);
		// lifecycleFor is keyed by ctx: re-attach the same state to the new ctx.
		attachFirstContact(ctx2, policy, state);
		const second = await deliverToTarget(ctx2, policy, registry.get(SENDER), {}, RESIDENT, "second", null);
		check("t-93-second-send-confirms: 首发消耗后第二次发送同 creator ⇒ 恢复原有 sender+receiver 确认框（2 次 ask），许可不再消耗", second.outcome === "delivered" && secondQuestions.calls.length === 2 && secondQuestions.calls[0] === "send-confirm" && secondQuestions.calls[1] === "receive-confirm" && state.remaining === 0 && state.finalizeCalls === 1 && registry.get(RESIDENT).inbox.length === 2);
	}
	{
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const outcome = await deliverToTarget(ctx, policy, registry.get(WORKER_A), {}, RESIDENT, "other", null);
		check("t-93-non-creator: 非创建者向 resident 发送不适用首发许可 ⇒ 照常走两个确认框，许可 remaining 不变（不被非创建者消耗）", outcome.outcome === "delivered" && questions.calls.length === 2 && state.remaining === 1 && state.finalizeCalls === 0 && registry.get(RESIDENT).inbox.length === 1);
	}
	{
		const policy = makePolicy({ blocks: [{ a: RESIDENT, b: SENDER, by: RESIDENT, createdAt: 1 }], blockedSenders: [] });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "blocked", null);
		const oldPolicy = makePolicy({ blockedSenders: [SENDER] });
		const oldQuestions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const oldCtx = makeCtx(registry, oldQuestions);
		attachFirstContact(oldCtx, oldPolicy, state);
		const oldOutcome = await deliverToTarget(oldCtx, oldPolicy, registry.get(SENDER), {}, RESIDENT, "blocked-old", null);
		check("t-93-blocked-kept: firstContact 不绕过 blocks / 旧 blockedSenders ⇒ refused、零弹框、许可不消耗、不投递", outcome.outcome === "refused" && outcome.text.includes("屏蔽") && oldOutcome.outcome === "refused" && oldOutcome.text.includes("屏蔽") && questions.calls.length === 0 && oldQuestions.calls.length === 0 && state.remaining === 1 && state.finalizeCalls === 0 && registry.get(RESIDENT).inbox.length === 0);
	}
	{
		const policy = makePolicy({ receiveMode: "reject" });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const refused = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "rejected", null);
		const policy2 = makePolicy({});
		const throwing = registry.get(RESIDENT);
		throwing.followup = () => { throw new Error("socket closed"); };
		throwing.steer = () => { throw new Error("socket closed"); };
		const questions2 = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx2 = makeCtx(registry, questions2);
		attachFirstContact(ctx2, policy2, state);
		let threw = false;
		try { await deliverToTarget(ctx2, policy2, registry.get(SENDER), {}, RESIDENT, "unknown", null); } catch { threw = true; }
	check("t-93/t-95 failure-not-consumed: receiveMode=reject 仍 refused 且不预留（正常 sender 门照旧询问）；commit 抛错 unknown ⇒ 不 finalize、预留保持 pending（fail-closed 不可再用），许可不重置", refused.outcome === "refused" && refused.text.includes("拒绝") && questions.calls.length === 1 && threw === true && state.remaining === 1 && state.finalizeCalls === 0 && state.reserveCalls === 1 && state.reserved !== null && state.releaseCalls === 0);
	}
	{
		// revalidate after prepare: permission consumed in between ⇒ refused, no commit.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const prepared = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, RESIDENT, "later", null);
		state.remaining = 0;
		state.reserved = null;
		const recheck = prepared.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, prepared.prepared) : { ok: false, outcome: prepared };
		check("t-93-revalidate: prepare 获准后许可被消耗/失效 ⇒ revalidatePreparedDelivery 拒绝原发送，不绕过确认门", prepared.kind === "prepared" && prepared.prepared.firstContact === true && recheck.ok === false && recheck.outcome.text.includes("首发许可") && registry.get(RESIDENT).inbox.length === 0);
	}
	{
		// Task path: assign to a role whose current session is the resident; firstContact skips dialogs and is consumed after delivered.
		const workspace = path.join(root, "t93-task");
		const team = makeTeam(workspace);
		team.roles.find((role) => role.role === "worker-a").current = RESIDENT;
		const policy = makePolicy({ teams: [team] });
		const registry = makeAgents([COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState({ from: COORD });
		const questions = makeQuestions([]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const result = await runTaskOperation({
			ctx, policy, sender: registry.get(COORD), exec: {}, payload: "first task", meta: null,
			targetExpr: "team:night-shift/worker-a", task: { op: "assign", team: "night-shift", key: "t93-a" },
			prepareDelivery, commitDelivery,
		});
		check("t-93-task-first-contact: task 路径 assign 给 resident 角色现任 ⇒ 首发免弹框、delivered 后消耗许可（task-flow 直 commit 后消费）", result.ok === true && result.receipt.delivery === "delivered" && questions.calls.length === 0 && state.remaining === 0 && state.finalizeCalls === 1 && registry.get(RESIDENT).inbox.length === 1);
	}
	// t-95 / T94-B1 + S1: reservation state machine, concurrency, failure handling, no unnecessary consumption.
	{
		// Existing pair: eligible permission is not needed and must not be consumed.
		const policy = makePolicy({ pairs: [{ a: SENDER, b: RESIDENT, createdAt: Date.now() }] });
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "paired", null);
		check("T94-S1-paired-no-consume: 已有有效 pair 的发送不预留也不消耗 firstContact（remaining 仍 1、reserve/finalize 0 次）", outcome.outcome === "delivered" && questions.calls.length === 0 && state.remaining === 1 && state.reserved === null && state.reserveCalls === 0 && state.finalizeCalls === 0 && registry.get(RESIDENT).inbox.length === 1);
	}
	{
		// T94-R2-1 regression: a transient other basis (provisional pair) appears and expires
		// during flight. revalidate must NOT release/clear the reserved first-contact permission;
		// delivery remains authorized by that valid reservation and finalizes it on success.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const prepared = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, RESIDENT, "race-pair", null);
		const hadFirstContact = prepared.kind === "prepared" && prepared.prepared.firstContact === true && state.reserved !== null;
		policy.raw().pairs.push({ a: SENDER, b: RESIDENT, createdAt: Date.now(), provisional: true, expiresAt: Date.now() + 15 });
		const recheck = prepared.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, prepared.prepared) : { ok: false, outcome: prepared };
		const keptPermission = prepared.kind === "prepared" && prepared.prepared.firstContact === true && state.reserved !== null && state.releaseCalls === 0;
		await new Promise((resolve) => setTimeout(resolve, 25));
		const finalCheck = prepared.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, prepared.prepared) : { ok: false };
		const delivered = finalCheck.ok ? commitDelivery(prepared.prepared) : null;
		if (delivered?.outcome === "delivered") await settleFirstContactAfterDelivery(ctx, prepared.prepared, "delivered");
		check("T94-R2-1-pair-expiry: 审批后 provisional pair 出现又到期（otherBasis 消失）⇒ revalidate 不释放/不清除 firstContact 预留（releaseCalls 0），仍以有效 firstContact 授权送达并 finalize 消耗", hadFirstContact && recheck.ok === true && keptPermission && finalCheck.ok === true && delivered?.outcome === "delivered" && state.finalizeCalls === 1 && state.remaining === 0 && state.releaseCalls === 0 && registry.get(RESIDENT).inbox.length === 1);
	}
	{
		// Reservation lost while a transient pair exists: must refuse, not switch to the transient basis.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const questions = makeQuestions([]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const prepared = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, RESIDENT, "no-fallback", null);
		policy.raw().pairs.push({ a: SENDER, b: RESIDENT, createdAt: Date.now() });
		state.remaining = 0;
		state.reserved = null;
		const recheck = prepared.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, prepared.prepared) : { ok: false, outcome: prepared };
		check("T94-R2-1-no-transient-fallback: prepared 依赖 firstContact 预留后预留被撤销/消耗，即使期间出现有效 pair 也 refused（不在 revalidate 切换依据、不误放行）", prepared.kind === "prepared" && prepared.prepared.firstContact === true && recheck.ok === false && recheck.outcome.text.includes("首发许可") && registry.get(RESIDENT).inbox.length === 0);
	}
	{
		// Reservation failure: fail-closed to the ordinary confirmation gates; never swallow and grant exemption.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState({ failReserve: true });
		const questions = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx = makeCtx(registry, questions);
		attachFirstContact(ctx, policy, state);
		const outcome = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "reserve-fail", null);
		check("T94-B1-reserve-fail: reserveFirstContact 失败（code=locked）⇒ fail-closed 退回正常 sender+receiver 确认门（2 次 ask），不豁免、不 finalize、许可不变", outcome.outcome === "delivered" && questions.calls.length === 2 && state.remaining === 1 && state.reserved === null && state.reserveCalls === 0 && state.finalizeCalls === 0);
	}
	{
		// Concurrent sends from the same creator: serialized end-to-end; only the first is exempt.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState({ finalizeDelayMs: 30 });
		const ctx = makeCtx(registry, undefined);
		attachFirstContact(ctx, policy, state);
		const [first, second] = await Promise.all([
			deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "concurrent-1", null),
			deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "concurrent-2", null),
		]);
		const outcomes = [first.outcome, second.outcome].sort();
		check("T94-B1-concurrency: 同一 creator 两条并发发送按 resident+from 串行 ⇒ 仅一条通过首发免确认 delivered（reserve/finalize 各 1 次），另一条在确认门被拒，不重复免确认送达", outcomes.join(",") === "delivered,refused" && state.reserveCalls === 1 && state.finalizeCalls === 1 && state.remaining === 0 && registry.get(RESIDENT).inbox.length === 1);
	}
	{
		// Finalize failure after a real delivery: reservation stays pending and unusable; the next send must go through normal gates.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState({ failFinalize: true });
		const ctx = makeCtx(registry, undefined);
		attachFirstContact(ctx, policy, state);
		const first = await deliverToTarget(ctx, policy, registry.get(SENDER), {}, RESIDENT, "finalize-fail", null);
		const reservedAfterFirst = state.reserved;
		const questions2 = makeQuestions([{ choice: "发送" }, { choice: "接收" }]);
		const ctx2 = makeCtx(registry, questions2);
		attachFirstContact(ctx2, policy, state);
		const second = await deliverToTarget(ctx2, policy, registry.get(SENDER), {}, RESIDENT, "after-finalize-fail", null);
		check("T94-B1-finalize-fail: delivered 后 finalize 失败（ELOCKED 重试仍未确认）⇒ 预留保持 pending 不可用，第二次发送不再免确认而走 sender+receiver 两确认框", first.outcome === "delivered" && state.finalizeCalls === 0 && reservedAfterFirst !== null && state.reserved === reservedAfterFirst && state.remaining === 1 && second.outcome === "delivered" && questions2.calls.length === 2 && registry.get(RESIDENT).inbox.length === 2);
	}
	{
		// Refused after prepare (e.g. block added before final recheck): release reservation so a later retry can still use it once.
		const policy = makePolicy({});
		const registry = makeAgents([SENDER, TARGET, COORD, WORKER_A, WORKER_B, RESIDENT]);
		const state = fcState();
		const ctx = makeCtx(registry, undefined);
		attachFirstContact(ctx, policy, state);
		const prepared = await prepareDelivery(ctx, policy, registry.get(SENDER), {}, RESIDENT, "refuse-release", null);
		policy.raw().blocks.push({ a: RESIDENT, b: SENDER, by: RESIDENT, createdAt: 1 });
		const recheck = prepared.kind === "prepared" ? await revalidatePreparedDelivery(ctx, policy, prepared.prepared) : { ok: false, outcome: prepared };
		const { settleFirstContactAfterDelivery } = await import("../lib/messaging.js");
		await settleFirstContactAfterDelivery(ctx, prepared.prepared, "refused");
		check("T94-B1-refused-release: prepare 预留后 revalidate 因新增 block 拒绝 ⇒ refused 释放预留（reserved 清空、remaining 仍 1，可重试一次），不 finalize 不投递", prepared.kind === "prepared" && recheck.ok === false && state.finalizeCalls === 0 && state.releaseCalls === 1 && state.reserved === null && state.remaining === 1 && registry.get(RESIDENT).inbox.length === 0);
	}
} finally {
	delete process.env.DSH_HOME;
	await rm(root, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nSECURITY FIXES TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
