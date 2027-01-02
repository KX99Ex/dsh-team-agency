// 0.10.2 Step 2b — v2 team_agency_task (start / done / abandon / get).
//
// Permissions: start/abandon = that team's current coordinator; done = ONLY the
// task's bound assigneeSessionId (and the task must still be open, or an
// identical repeated done is an idempotent no-op); get = coordinator or bound
// assigneeSessionId. assigneeRole cannot be coordinator (invalid-assignee).
//
// Delivery choice on start: start is appended first; then the task brief is
// delivered through the v2 delivery layer (cold resume allowed, with the same
// cwd/workspace and revalidation checks). If delivery is refused/fails, the
// failure is recorded as a `delivery` event (purpose=assign, outcome=refused)
// and the task is immediately closed by a system `abandon` event
// (by="system:delivery-failed", reason="delivery-failed") so the role is not
// left locked and nobody pretends the member is lost; the tool returns
// ok:false error.code="delivery-failed" with the created taskId/delivery. The
// assignee session is never changed/reassigned.
//
// Pre-enqueue recheck (0.10.2 t-180 fix): after ensureLive/resume resolves,
// the task state is re-read under the task store lock and the delivery-layer
// `beforeEnqueue` callback rechecks once more immediately before steer/followup.
// If the task is no longer open (abandoned/done while ensureLive was awaited),
// nothing is enqueued/woken: the delivery is recorded refused (reason
// task-abandoned / task-done) and the real terminal state is kept; start
// returns task-abandoned (abandoned) or ok:true status done (done). A task
// abandoned before enqueue therefore never gets a delivered record. Symmetric:
// abandon under the no-delivery-record gate re-checks the lock and refuses with
// abandon-not-eligible if a successful delivery(assign, delivered) appeared.
//
// done notification to coordinator: after the done event, the coordinator is
// notified via the v2 delivery layer; a refused/failed notification is
// recorded as a `delivery` event (purpose=done-notify, outcome=refused) and the
// task stays done (never reopened). Repeated identical done = no-op (no new
// event, no new notification); a different result or any terminal conflict is
// rejected.
//
// abandon: coordinator-only. Open tasks with no successful
// delivery(assign, delivered) record may be abandoned directly
// (reason=no-delivery-record / code=delivery-unknown). Otherwise the host must
// prove the bound assignee session is missing / unrecoverable / workspace
// unavailable: live or cold with usable cwd is NOT eligible; observeSession
// NotFound/Corruption or unusable cwd is eligible; any other read error,
// non-array/throw from listSessions, or missing host ability is cannot-verify
// (not eligible). A slow/no-reply member or a single tool error is NOT eligible.

import { statSync } from "node:fs";

function fail(code, message, extra = {}) {
	return { ok: false, error: { code, message }, ...extra };
}

function isoNow(taskStore) {
	return taskStore.nowIso();
}

function validateArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "task 参数必须是对象。" } };
	const action = args.action;
	if (!["start", "done", "abandon", "get"].includes(action)) return { error: { code: "invalid-action", message: "action 必须是 start / done / abandon / get 之一。" } };
	const allowedByAction = {
		start: new Set(["action", "team", "role", "brief"]),
		done: new Set(["action", "team", "taskId", "result"]),
		abandon: new Set(["action", "team", "taskId", "reason"]),
		get: new Set(["action", "team", "taskId"]),
	};
	const unknown = Object.keys(args).filter((key) => !allowedByAction[action].has(key));
	if (unknown.length > 0) return { error: { code: "invalid-args", message: `task action=${action} 不接受字段：${unknown.join("、")}。` } };
	if (typeof args.team !== "string" || args.team.trim() === "") return { error: { code: "invalid-args", message: "task 需要 team（团队名）。" } };
	const team = args.team.trim();
	if (action === "start") {
		if (typeof args.role !== "string" || args.role.trim() === "") return { error: { code: "invalid-args", message: "start 需要 role（目标角色名）。" } };
		if (typeof args.brief !== "string" || args.brief.trim() === "") return { error: { code: "invalid-args", message: "start 需要非空 brief 任务书。" } };
		return { value: { action, team, role: args.role.trim(), brief: args.brief } };
	}
	if (typeof args.taskId !== "string" || args.taskId.trim() === "") return { error: { code: "invalid-args", message: `${action} 需要 taskId（t-N）。` } };
	const taskId = args.taskId.trim();
	if (!/^t-[1-9][0-9]*$/u.test(taskId)) return { error: { code: "invalid-args", message: "taskId 必须形如 t-1、t-2（新编号从 1 起）。" } };
	if (action === "done") {
		if (typeof args.result !== "string" || args.result.trim() === "") return { error: { code: "invalid-args", message: "done 需要非空 result 文本。" } };
		return { value: { action, team, taskId, result: args.result } };
	}
	if (action === "abandon") {
		if (args.reason !== undefined && (typeof args.reason !== "string" || args.reason.trim() === "")) return { error: { code: "invalid-args", message: "abandon 的 reason 若给出必须是非空字符串。" } };
		return { value: { action, team, taskId, ...(args.reason === undefined ? {} : { reason: args.reason }) } };
	}
	return { value: { action, team, taskId } };
}

function findTeam(teams, name) {
	return teams.find((entry) => entry.name === name);
}

function isCoordinator(team, caller) {
	return team.roles.some((role) => role.role === "coordinator" && role.current === caller);
}

function findTaskInState(state, team, taskId) {
	const task = state.tasks.find((entry) => entry.taskId === taskId);
	if (task === undefined || task.teamId !== team.id || task.team !== team.name) return null;
	return task;
}

function clone(value) {
	return structuredClone(value);
}

export function buildTaskBriefText({ taskId, team, role, brief }) {
	return [
		`【任务派发 ${taskId}】团队 ${team} · 角色 ${role}`,
		"目标：完成本次指派任务并按期回交结果。",
		"输入（任务书）：",
		brief,
		`产出验收：按任务书完成，并用 team_agency_task action=done team=${team} taskId=${taskId} result=<结果> 回交；无法完成时告知 coordinator。`,
		`请回执：“收到 ${taskId}”（用 team_agency_send 向 coordinator 回执）。`,
	].join("\n");
}

function buildDoneNotificationText({ taskId, team, assigneeRole, assigneeSessionId, result }) {
	return [
		`【任务完成 ${taskId}】团队 ${team} · 角色 ${assigneeRole}（会话 ${assigneeSessionId}）已回交结果：`,
		result,
		`查看：team_agency_task action=get team=${team} taskId=${taskId}`,
	].join("\n");
}

/**
 * Ensure a role incumbent is live and still the current seat holder. Does NOT
 * enqueue anything; the caller performs the pre-enqueue task-state recheck and
 * the actual enqueue atomically under the task lock.
 */
async function prepareTaskDelivery({ delivery, core, teamId, targetRole, targetSessionId, signal }) {
	if (targetSessionId === undefined || targetSessionId === null || targetSessionId === "") {
		return { ok: false, outcome: { status: "refused", reason: "target-vacant", detail: `角色 ${targetRole} 当前空缺` } };
	}
	let live;
	try {
		live = await delivery.ensureLive(targetSessionId, { signal });
	} catch (error) {
		live = { ok: false, reason: "resume-failed", detail: String(error?.message ?? error) };
	}
	if (live?.ok !== true) return { ok: false, outcome: { status: "refused", reason: live?.reason ?? "resume-failed", detail: live?.detail ?? "目标会话不可唤醒" } };
	const actualId = live.agent?.id ?? live.agent?.session?.header?.id ?? live.agent?.session?.id;
	if (actualId !== targetSessionId) return { ok: false, outcome: { status: "refused", reason: "resume-id-mismatch", detail: `恢复后实际 id=${String(actualId)}（预期 ${targetSessionId}）` } };
	let fresh;
	try {
		fresh = await core.getTeam(teamId);
	} catch (error) {
		return { ok: false, outcome: { status: "refused", reason: error?.code ?? "store-error", detail: `复核团队失败：${error?.message ?? error}` } };
	}
	if (fresh === null || fresh === undefined) return { ok: false, outcome: { status: "refused", reason: "team-changed", detail: "团队已被删除" } };
	const seat = fresh.roles.find((entry) => entry.role === targetRole);
	if (seat === undefined || seat.current !== targetSessionId) return { ok: false, outcome: { status: "refused", reason: "target-changed", detail: `角色 ${targetRole} 现任已变化` } };
	return { ok: true, agent: live.agent, teamName: fresh.name };
}

/** Deliver an internal task text to a role incumbent, with cwd/revalidation via delivery layer. */
async function deliverTaskText({ delivery, core, teamId, targetRole, targetSessionId, senderId, fromRole, text, signal }) {
	const prepared = await prepareTaskDelivery({ delivery, core, teamId, targetRole, targetSessionId, signal });
	if (prepared.ok !== true) return prepared.outcome;
	const outcome = delivery.enqueue(prepared.agent, { senderId, text, kind: "team", teamName: prepared.teamName, fromRole });
	if (outcome.status === "delivered") return { status: "delivered", mode: outcome.mode };
	return { status: "refused", reason: outcome.reason ?? "enqueue-failed", detail: outcome.detail };
}

/**
 * Prove (from the host) that the bound assignee session is missing /
 * unrecoverable / unreadable. A cold but readable session is NOT eligible.
 */
function workspaceUsable(cwd) {
	if (typeof cwd !== "string" || cwd === "") return { ok: false, detail: "会话记录缺少 cwd" };
	let stat;
	try {
		stat = statSync(cwd);
	} catch (error) {
		return { ok: false, detail: `工作区目录不可用：${cwd}（${error?.code ?? error?.message ?? error}）` };
	}
	if (!stat.isDirectory()) return { ok: false, detail: `工作区不是目录：${cwd}` };
	return { ok: true };
}

export async function verifyAssigneeUnavailable({ agents, sessionQuery } = {}, sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return { eligible: false, reason: "invalid-session", evidence: "任务没有绑定有效会话" };
	let live;
	try {
		live = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
	} catch (error) {
		return { eligible: false, reason: "liveness-read-error", evidence: `agents.get 读取失败（不能据此判不可恢复）：${error?.name ?? "Error"}: ${error?.message ?? error}` };
	}
	if (live !== undefined && live !== null) {
		const ws = workspaceUsable(live?.session?.header?.cwd);
		if (!ws.ok) return { eligible: true, reason: "assignee-workspace-unavailable", code: "workspace-unavailable", evidence: `live 会话工作区不可用：${ws.detail}` };
		return { eligible: false, reason: "assignee-live", evidence: "agents.get 显示该会话仍有活动代理且工作区可用" };
	}
	if (typeof sessionQuery?.observeSession === "function") {
		let obs;
		try {
			obs = await sessionQuery.observeSession(sessionId, { projectionMode: "all" });
		} catch (error) {
			const name = typeof error?.name === "string" && error.name !== "" ? error.name : "Error";
			const message = String(error?.message ?? error);
			if (name === "SessionPersistenceNotFoundError") {
				return { eligible: true, reason: "assignee-missing", code: "session-not-found", evidence: `${name}: ${message}` };
			}
			if (name === "SessionPersistenceCorruptionError") {
				return { eligible: true, reason: "assignee-unrecoverable", code: "session-corrupt", evidence: `${name}: ${message}` };
			}
			return { eligible: false, reason: "cannot-verify", evidence: `observeSession 读取失败（非 NotFound/Corruption，不能核实缺失/不可恢复）：${name}: ${message}` };
		}
		let headerCwd;
		try { headerCwd = obs?.header?.cwd; } finally { try { obs?.[Symbol.dispose]?.(); } catch { /* lease */ } }
		const ws = workspaceUsable(headerCwd);
		if (!ws.ok) return { eligible: true, reason: "assignee-workspace-unavailable", code: "workspace-unavailable", evidence: `冷会话可读但工作区不可用：${ws.detail}` };
		return { eligible: false, reason: "assignee-exists", evidence: "observeSession 可读且工作区可用：会话仍存在（冷/空闲/慢不算不可恢复）" };
	}
	if (typeof sessionQuery?.listSessions === "function") {
		let records;
		try {
			records = await sessionQuery.listSessions();
		} catch (error) {
			return { eligible: false, reason: "cannot-verify", evidence: `listSessions 读取失败（不能核实缺失/不可恢复）：${error?.name ?? "Error"}: ${error?.message ?? error}` };
		}
		if (!Array.isArray(records)) {
			return { eligible: false, reason: "cannot-verify", evidence: `listSessions 返回非数组（${records === null ? "null" : typeof records}），不能核实缺失/不可恢复` };
		}
		const record = records.find((entry) => entry?.header?.id === sessionId);
		if (record !== undefined) {
			const ws = workspaceUsable(record?.header?.cwd);
			if (!ws.ok) return { eligible: true, reason: "assignee-workspace-unavailable", code: "workspace-unavailable", evidence: `listSessions 找到会话但工作区不可用：${ws.detail}` };
			return { eligible: false, reason: "assignee-exists", evidence: "listSessions 中存在该会话且工作区可用（冷会话不算不可恢复）" };
		}
		return { eligible: true, reason: "assignee-missing", code: "session-not-found", evidence: "agents.get 无活动代理且 listSessions 数组不含此会话" };
	}
	return { eligible: false, reason: "cannot-verify", evidence: "宿主缺少 agents.get / sessionQuery 能力，无法核实会话不存在/不可恢复" };
}

/**
 * Execute team_agency_task. Returns structured {ok, action, task?, taskId?, ...}.
 */
export async function runTaskAction({ core, taskStore, delivery, agents, sessionQuery, args, caller, signal } = {}) {
	const validated = validateArgs(args);
	if (validated.error !== undefined) return { ok: false, action: args?.action, ...fail(validated.error.code, validated.error.message) };
	const input = validated.value;
	if (typeof caller !== "string" || caller.trim() === "") return { ok: false, action: input.action, ...fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。") };
	if (core === undefined || typeof core.listTeams !== "function" || typeof core.getTeam !== "function") return { ok: false, action: input.action, ...fail("unsupported", "团队核心未注入。") };
	if (taskStore === undefined) return { ok: false, action: input.action, ...fail("unsupported", "任务存储未注入。") };

	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return { ok: false, action: input.action, ...fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`) };
	}
	const team = findTeam(teams, input.team);
	if (team === undefined) return { ok: false, action: input.action, ...fail("team-not-found", `团队不存在：${input.team}`) };

	try {
		if (input.action === "start") return await startTask({ core, taskStore, delivery, team, input, caller, signal });
		if (input.action === "done") return await doneTask({ core, taskStore, delivery, team, input, caller, signal });
		if (input.action === "abandon") return await abandonTask({ taskStore, agents, sessionQuery, team, input, caller });
		return await getTask({ taskStore, team, input, caller });
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "error";
		return { ok: false, action: input.action, ...fail(code, String(error?.message ?? error)) };
	}
}

async function startTask({ core, taskStore, delivery, team, input, caller, signal }) {
	if (!isCoordinator(team, caller)) return fail("not-coordinator", `只有团队 ${team.name} 的现任 coordinator 可以 start 任务。`);
	if (input.role === "coordinator") return fail("invalid-assignee", "assigneeRole 不能是 coordinator（coordinator 派活，不接被派任务）。");
	const seat = team.roles.find((entry) => entry.role === input.role);
	if (seat === undefined) return fail("role-not-found", `团队 ${team.name} 不存在角色 ${input.role}。`);
	if (typeof seat.current !== "string" || seat.current === "") return fail("role-vacant", `角色 ${input.role} 当前空缺，不能派发任务。`);
	const assigneeSessionId = seat.current;
	let started;
	try {
		started = await taskStore.update(team.teamRoot, (ctx) => {
			if (ctx.state.tasks.some((task) => task.teamId === team.id && task.team === team.name && task.assigneeRole === input.role && task.status === "open")) {
				throw Object.assign(new Error(`角色 ${input.role} 已有 open 任务，不能重复 start`), { code: "role-has-open-task" });
			}
			const taskId = `t-${ctx.state.nextTaskNumber}`;
			const startedAt = ctx.nowIso();
			ctx.emit({ type: "start", taskId, teamId: team.id, team: team.name, assigneeRole: input.role, assigneeSessionId, startedAt, brief: input.brief });
			const task = clone(ctx.state.tasks.find((entry) => entry.taskId === taskId));
			return { taskId, task };
		});
	} catch (error) {
		return fail(error?.code ?? "task-store-error", String(error?.message ?? error));
	}
	const { taskId } = started;
	const text = buildTaskBriefText({ taskId, team: team.name, role: input.role, brief: input.brief });
	const prepared = await prepareTaskDelivery({
		delivery, core, teamId: team.id, targetRole: input.role, targetSessionId: assigneeSessionId, signal,
	});
	let recorded;
	let deliveryOutcome;
	try {
		recorded = await taskStore.update(team.teamRoot, (ctx) => {
			const task = findTaskInState(ctx.state, team, taskId);
			if (task === null) throw Object.assign(new Error(`任务 ${taskId} 在投递期间消失`), { code: "task-not-found" });
			const at = ctx.nowIso();
			let outcome;
			if (task.status !== "open") {
				// The task became terminal while ensureLive was awaited (e.g. the
				// coordinator abandoned it, or the assignee called done): never
				// enqueue/wake the target; record a refused delivery with the
				// terminal reason and keep the real terminal state.
				const reason = task.status === "abandoned" ? "task-abandoned" : "task-done";
				outcome = { status: "refused", reason, detail: `任务 ${taskId} 在投递入队前已 ${task.status}：不入队、不唤醒投递` };
			} else if (prepared.ok !== true) {
				outcome = prepared.outcome;
			} else {
				// Enqueue is synchronous and runs while the task lock is held, so
				// abandon/done cannot slip between the open recheck and the actual
				// steer/followup. The delivery-layer pre-enqueue callback rechecks
				// again immediately before touching the agent.
				const queued = delivery.enqueue(prepared.agent, {
					senderId: caller, text, kind: "team", teamName: prepared.teamName, fromRole: "coordinator",
					beforeEnqueue: () => {
						const current = findTaskInState(ctx.state, team, taskId);
						if (current === null) return { allow: false, reason: "task-not-found", detail: `任务 ${taskId} 不存在` };
						if (current.status !== "open") {
							return {
								allow: false,
								reason: current.status === "abandoned" ? "task-abandoned" : "task-done",
								detail: `任务 ${taskId} 在投递入队前已 ${current.status}：不入队、不唤醒投递`,
							};
						}
						return { allow: true };
					},
				});
				outcome = queued.status === "delivered"
					? { status: "delivered", mode: queued.mode }
					: { status: "refused", reason: queued.reason ?? "enqueue-failed", detail: queued.detail };
			}
			const deliveryEvent = {
				type: "delivery", taskId, teamId: team.id, purpose: "assign", at, outcome: outcome.status,
				...(outcome.mode === undefined ? {} : { mode: outcome.mode }),
				...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
				...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
			};
			ctx.emit(deliveryEvent);
			deliveryOutcome = outcome;
			const afterDelivery = ctx.state.tasks.find((entry) => entry.taskId === taskId);
			// Only a still-open task is rolled back by a system abandon. If the task
			// became terminal while delivery was in flight (e.g. the assignee already
			// called done), keep that terminal state: never emit an illegal second
			// terminal event and never report a legitimate race as corrupt.
			if (outcome.status !== "delivered" && afterDelivery.status === "open") {
				ctx.emit({
					type: "abandon", taskId, teamId: team.id, by: "system:delivery-failed", at: ctx.nowIso(), reason: "delivery-failed",
					evidence: `任务书投递失败：${outcome.reason ?? "refused"}${outcome.detail ? `（${outcome.detail}）` : ""}`,
				});
			}
			return clone(ctx.state.tasks.find((entry) => entry.taskId === taskId));
		});
	} catch (error) {
		return { ok: false, action: "start", taskId, delivery: deliveryOutcome, ...fail(error?.code ?? "task-store-error", `任务 ${taskId} 已落账但记录投递结果失败：${error?.message ?? error}`) };
	}
	if (deliveryOutcome.status !== "delivered") {
		if (recorded.status === "done") {
			return {
				ok: true, action: "start", taskId, status: "done", task: recorded, delivery: deliveryOutcome,
				message: `任务 ${taskId} 在投递入队前已被 assignee done：不入队、不唤醒投递；保持 done 终态（不追加系统 abandon、不报 corrupt）；投递记录 refused（${deliveryOutcome.reason ?? "refused"}${deliveryOutcome.detail ? `：${deliveryOutcome.detail}` : ""}）。`,
			};
		}
		if (recorded.status === "abandoned" && deliveryOutcome.reason === "task-abandoned") {
			return {
				ok: false, action: "start", taskId, status: "abandoned", task: recorded, delivery: deliveryOutcome,
				...fail("task-abandoned", `任务 ${taskId} 在任务书投递入队前已 abandoned：未入队、未唤醒投递；保持 abandoned 终态，不重开。`),
			};
		}
		return {
			ok: false, action: "start", taskId, status: recorded.status, task: recorded, delivery: deliveryOutcome,
			...fail("delivery-failed", `任务 ${taskId} 已落账但任务书投递失败（${deliveryOutcome.reason ?? "refused"}${deliveryOutcome.detail ? `：${deliveryOutcome.detail}` : ""}）；已记录 delivery 失败并按回滚记系统 abandoned（释放角色锁，不伪装成员失联、不换人、未投递）。`),
		};
	}
	if (recorded.status === "done") {
		return { ok: true, action: "start", taskId, status: "done", task: recorded, delivery: deliveryOutcome, message: `任务 ${taskId} 在任务书投递完成前/期间已由 assignee done：保持 done 终态，投递记录 delivered。` };
	}
	if (recorded.status === "abandoned") {
		return {
			ok: false, action: "start", taskId, status: "abandoned", task: recorded, delivery: deliveryOutcome,
			...fail("task-abandoned", `任务 ${taskId} 在任务书投递期间已被 abandoned（投递结果 delivered 已记录）；保持 abandoned 终态，不重开。`),
		};
	}
	return { ok: true, action: "start", taskId, status: recorded.status, task: recorded, delivery: deliveryOutcome, message: `任务 ${taskId} 已派发给团队 ${team.name} 的角色 ${input.role}（会话 ${assigneeSessionId}）并投递任务书；请等待回执“收到 ${taskId}”。` };
}

async function doneTask({ core, taskStore, delivery, team, input, caller, signal }) {
	let done;
	try {
		done = await taskStore.update(team.teamRoot, (ctx) => {
			const task = findTaskInState(ctx.state, team, input.taskId);
			if (task === null) throw Object.assign(new Error(`任务不存在：${input.taskId}`), { code: "task-not-found" });
			if (caller !== task.assigneeSessionId) throw Object.assign(new Error(`只有任务绑定现任 ${task.assigneeSessionId} 可以 done（调用者 ${caller}）`), { code: "not-assignee" });
			if (task.status === "done") {
				if (task.result === input.result) return { idempotent: true, task: clone(task) };
				throw Object.assign(new Error(`任务 ${task.taskId} 已 done，结果不可更改`), { code: "task-already-done" });
			}
			if (task.status === "abandoned") throw Object.assign(new Error(`任务 ${task.taskId} 已 abandoned，不能再 done`), { code: "task-abandoned" });
			ctx.emit({ type: "done", taskId: task.taskId, teamId: team.id, sessionId: caller, at: ctx.nowIso(), result: input.result });
			return { idempotent: false, task: clone(ctx.state.tasks.find((entry) => entry.taskId === task.taskId)) };
		});
	} catch (error) {
		return fail(error?.code ?? "task-store-error", String(error?.message ?? error));
	}
	if (done.idempotent) {
		return { ok: true, action: "done", taskId: input.taskId, status: "done", idempotent: true, task: done.task, message: `任务 ${input.taskId} 已 done 且结果相同：幂等 no-op（未追加事件、未重复通知）。` };
	}
	// Notify coordinator; failure is recorded but never reopens the task.
	let fresh = null;
	try { fresh = await core.getTeam(team.id); } catch { fresh = null; }
	const coordSeat = fresh?.roles?.find((role) => role.role === "coordinator");
	const coordSession = typeof coordSeat?.current === "string" && coordSeat.current !== "" ? coordSeat.current : null;
	let notification;
	if (coordSession === null) {
		notification = { status: "refused", reason: "coordinator-vacant", detail: "coordinator 角色当前空缺，无法通知" };
	} else {
		notification = await deliverTaskText({
			delivery, core, teamId: team.id, targetRole: "coordinator", targetSessionId: coordSession,
			senderId: caller, fromRole: done.task.assigneeRole,
			text: buildDoneNotificationText({ taskId: input.taskId, team: team.name, assigneeRole: done.task.assigneeRole, assigneeSessionId: caller, result: input.result }),
			signal,
		});
	}
	let finalTask;
	try {
		finalTask = await taskStore.update(team.teamRoot, (ctx) => {
			const task = findTaskInState(ctx.state, team, input.taskId);
			if (task === null) throw Object.assign(new Error(`任务 ${input.taskId} 在通知期间消失`), { code: "task-not-found" });
			ctx.emit({
				type: "delivery", taskId: input.taskId, teamId: team.id, purpose: "done-notify", at: ctx.nowIso(), outcome: notification.status,
				...(notification.mode === undefined ? {} : { mode: notification.mode }),
				...(notification.reason === undefined ? {} : { reason: notification.reason }),
				...(notification.detail === undefined ? {} : { detail: notification.detail }),
			});
			return clone(ctx.state.tasks.find((entry) => entry.taskId === input.taskId));
		});
	} catch (error) {
		return { ok: true, action: "done", taskId: input.taskId, status: "done", idempotent: false, task: done.task, notification, warning: `任务已 done 但记录通知结果失败：${error?.message ?? error}` };
	}
	const notifyOk = notification.status === "delivered";
	return {
		ok: true, action: "done", taskId: input.taskId, status: "done", idempotent: false, task: finalTask, notification,
		message: notifyOk
			? `任务 ${input.taskId} 已标记 done，并已通知 coordinator（会话 ${coordSession}）。`
			: `任务 ${input.taskId} 已标记 done，但通知 coordinator 失败（${notification.reason ?? "refused"}${notification.detail ? `：${notification.detail}` : ""}）；任务保持 done、不重开。`,
	};
}

async function abandonTask({ taskStore, agents, sessionQuery, team, input, caller }) {
	if (!isCoordinator(team, caller)) return fail("not-coordinator", `只有团队 ${team.name} 的现任 coordinator 可以 abandon 任务。`);
	const state = await taskStore.withLockedState(team.teamRoot, (current) => current);
	const existing = findTaskInState(state, team, input.taskId);
	if (existing === null) return fail("task-not-found", `任务不存在：${input.taskId}`);
	if (existing.status === "done") return fail("task-already-done", `任务 ${input.taskId} 已 done，不能 abandon。`);
	if (existing.status === "abandoned") return fail("task-already-abandoned", `任务 ${input.taskId} 已 abandoned，无需重复 abandon。`);
	// Open tasks without any successful delivery(assign, delivered) record are
	// leftovers (start's second update failed/crashed, or delivery unknown):
	// the coordinator may abandon them directly to release the role lock.
	const hasDeliveredAssign = (existing.deliveries ?? []).some((entry) => entry.purpose === "assign" && entry.outcome === "delivered");
	const verification = hasDeliveredAssign
		? await verifyAssigneeUnavailable({ agents, sessionQuery }, existing.assigneeSessionId)
		: {
			eligible: true, reason: "no-delivery-record", code: "delivery-unknown",
			evidence: "任务无成功 delivery(assign, delivered) 记录（投递未知/落账残留）；按裁定允许 coordinator 直接 abandon 释放角色锁",
		};
	if (verification.eligible !== true) {
		return fail("abandon-not-eligible", `不能 abandon：宿主核实不满足（${verification.reason}：${verification.evidence}）。冷/慢/no-reply 或单次工具报错不算不可恢复。`, { verification });
	}
	let abandoned;
	try {
		abandoned = await taskStore.update(team.teamRoot, (ctx) => {
			const task = findTaskInState(ctx.state, team, input.taskId);
			if (task === null) throw Object.assign(new Error(`任务不存在：${input.taskId}`), { code: "task-not-found" });
			if (task.status === "done") throw Object.assign(new Error(`任务 ${input.taskId} 已在核实期间 done，不能 abandon`), { code: "task-already-done" });
			if (task.status === "abandoned") throw Object.assign(new Error(`任务 ${input.taskId} 已 abandoned`), { code: "task-already-abandoned" });
			// no-delivery-record eligibility is stale if start's second update
			// managed to enqueue and record a delivered brief meanwhile: never
			// abandon a task whose brief was actually delivered under this gate.
			if (verification.reason === "no-delivery-record" && (task.deliveries ?? []).some((entry) => entry.purpose === "assign" && entry.outcome === "delivered")) {
				throw Object.assign(new Error(`任务 ${input.taskId} 在核实期间已成功投递任务书（出现 delivery(assign, delivered) 记录），不能再按 no-delivery-record 直接 abandon；请按宿主核实门重试`), { code: "abandon-not-eligible" });
			}
			ctx.emit({
				type: "abandon", taskId: task.taskId, teamId: team.id, by: caller, at: ctx.nowIso(),
				reason: input.reason ?? verification.reason ?? "assignee-unavailable",
				evidence: verification.evidence,
			});
			return clone(ctx.state.tasks.find((entry) => entry.taskId === task.taskId));
		});
	} catch (error) {
		return fail(error?.code ?? "task-store-error", String(error?.message ?? error));
	}
	return { ok: true, action: "abandon", taskId: input.taskId, status: "abandoned", task: abandoned, verification, message: `任务 ${input.taskId} 已 abandoned（不计 done）；证据：${verification.evidence}` };
}

async function getTask({ taskStore, team, input, caller }) {
	const state = await taskStore.withLockedState(team.teamRoot, (current) => current);
	const task = findTaskInState(state, team, input.taskId);
	if (task === null) return fail("task-not-found", `任务不存在：${input.taskId}`);
	const coordinator = isCoordinator(team, caller);
	if (!coordinator && caller !== task.assigneeSessionId) return fail("forbidden", `只有团队 ${team.name} 的现任 coordinator 或任务绑定现任 ${task.assigneeSessionId} 可以查看 ${input.taskId}。`);
	const events = state.events.filter((event) => event.taskId === input.taskId).map((event) => clone(event));
	return { ok: true, action: "get", taskId: input.taskId, task: clone(task), events, deliveries: clone(task.deliveries ?? []) };
}

export function formatTaskResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const lines = [`task ${result.action ?? "?"} 失败 [${result.error?.code ?? "error"}]：${result.error?.message ?? "未知错误"}`];
		if (result.taskId !== undefined) lines.push(`taskId：${result.taskId}${result.status ? `；status：${result.status}` : ""}`);
		if (result.delivery !== undefined) lines.push(`投递：${result.delivery.status}${result.delivery.reason ? `（${result.delivery.reason}${result.delivery.detail ? `：${result.delivery.detail}` : ""}）` : ""}`);
		if (result.verification !== undefined) lines.push(`核实：${result.verification.reason}；证据：${result.verification.evidence}`);
		return lines.join("\n");
	}
	const task = result.task;
	if (result.action === "get") {
		const lines = [
			`任务 ${task.taskId}（团队 ${task.team} · 角色 ${task.assigneeRole} · 状态 ${task.status}）`,
			`绑定现任会话：${task.assigneeSessionId}`,
			`startedAt：${task.startedAt}`,
			`brief：${task.brief}`,
			...(task.status === "done" ? [`doneAt：${task.doneAt}`, `result：${task.result}`] : []),
			...(task.status === "abandoned" ? [`abandonedAt：${task.abandonedAt}`, `abandonedBy：${task.abandonedBy}`, `abandonReason：${task.abandonReason}`, `abandonEvidence：${task.abandonEvidence ?? ""}`] : []),
			`投递记录：${(result.deliveries ?? []).length === 0 ? "（无）" : (result.deliveries ?? []).map((d) => `${d.purpose}@${d.at}:${d.outcome}${d.mode ? `/${d.mode}` : ""}${d.reason ? `(${d.reason}${d.detail ? `:${d.detail}` : ""})` : ""}`).join("；")}`,
			`事件时间线：${result.events.map((e) => `#${e.seq} ${e.type}${e.type === "delivery" ? `(${e.purpose}:${e.outcome})` : ""}${e.at ?? e.startedAt ?? ""}`).join(" → ")}`,
		];
		return lines.join("\n");
	}
	if (result.action === "start") {
		return `${result.message}${result.delivery ? `\n投递：${result.delivery.status}${result.delivery.mode ? `（${result.delivery.mode}）` : ""}` : ""}`;
	}
	if (result.action === "done") {
		return `${result.message}${result.idempotent ? "" : `\n结果预览：${String(task?.result ?? "").slice(0, 200)}`}`;
	}
	if (result.action === "abandon") {
		return `${result.message}\n证据：${result.verification?.evidence ?? task?.abandonEvidence ?? ""}`;
	}
	return result.message ?? `task ${result.action} 完成。`;
}
