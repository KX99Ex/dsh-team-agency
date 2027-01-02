// 0.10.2 Step 3a — task watchdog (v2 runtime internal timer).
//
// Timing: every open task has lastActiveAt (startedAt initially) persisted in
// tasks-v2.jsonl; ONLY the assignee's own in-team send (`activity` event)
// refreshes it. Coordinator messages/probe, other members' messages, session
// liveness/idle or tool activity NEVER refresh it.
//
// Every N minutes (default 10, runtime option watchdogMinutes) without activity
// the watchdog reminds the team's current coordinator through the public
// delivery layer, at most once per N-minute cycle (cycles are aligned to
// lastActiveAt: lastActiveAt + k*N). Reminder delivery failure is recorded and
// retried on the next poll (the cycle is not marked reminded); tasks are never
// auto-done/abandoned and the assignee is never auto-poked.
//
// Restart recovery: start() rescans open tasks + lastActiveAt from the task
// ledgers. Overdue tasks wait for a short startup grace (default 5_000 ms,
// option watchdogGraceMs) and then send ONE catch-up reminder for the current
// cycle, avoiding a storm. Reminder counts/lastReminderAt are runtime-local
// (reset on restart) while lastActiveAt is durable.
//
// Timer: start() schedules a single poll timer (pollIntervalMs default
// min(60s, period/4)) via injectable setTimer/clearTimer and clock `now`;
// dispose() clears it. createV2Runtime does NOT auto-start; applyV2 starts it
// inside ctx.effect and disposes it on unload.

import { stateError } from "../state-io.js";

export const DEFAULT_WATCHDOG_MINUTES = 10;
export const DEFAULT_WATCHDOG_GRACE_MS = 5000;
export const DEFAULT_WATCHDOG_POLL_MAX_MS = 60_000;

function fmtDuration(ms) {
	const abs = Math.max(0, ms);
	if (abs < 60_000) return `${Math.round(abs / 1000)} 秒`;
	if (abs < 3_600_000) return `${(abs / 60_000).toFixed(1)} 分钟`;
	return `${(abs / 3_600_000).toFixed(1)} 小时`;
}

function formatReading(value) {
	if (value === null || value === undefined) return "不可得";
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	try { return JSON.stringify(value).slice(0, 200); } catch { return String(value); }
}

function buildReminderText({ team, task, reminderNumber, nowMs, lastActiveMs, startedAtMs, minutes, readings }) {
	const elapsed = nowMs - startedAtMs;
	const age = nowMs - lastActiveMs;
	const liveText = readings.live === true ? "存活" : readings.live === false ? "不存活（冷/无活动代理）" : "未知";
	const statusText = readings.status ?? "未知";
	return [
		`【任务看门狗提醒 · 第 ${reminderNumber} 次】团队 ${team.name} · 任务 ${task.taskId}`,
		`- 角色：${task.assigneeRole}；绑定会话：${task.assigneeSessionId}`,
		`- 开始：${task.startedAt}；最近活跃（assignee 自己发出的 send）：${new Date(lastActiveMs).toISOString()}`,
		`- 已持续：${fmtDuration(elapsed)}；距上次活跃：${fmtDuration(age)}；看门狗周期：${minutes} 分钟`,
		`- 提醒次数：第 ${reminderNumber} 次（每 N 分钟周期最多提醒一次；只有 assignee 自己发出的队内 send 会刷新计时）`,
		`- session 读数：存活=${liveText}；运行态=${statusText}；最近活动=${formatReading(readings.recentActivity)}；上下文水位=${formatReading(readings.contextPressure)}`,
		"提示：coordinator 手动 probe/发消息不重置计时；看门狗只提醒 coordinator，不会自动戳 assignee，也不会把任务当作 done。可选择等待、probe 一次、升级用户或核实后 abandon。",
	].join("\n");
}

export function createTaskWatchdog(options = {}) {
	const minutes = options.minutes ?? DEFAULT_WATCHDOG_MINUTES;
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) throw stateError("invalid-watchdog-config", "watchdogMinutes 必须是正数");
	const periodMs = Math.max(1, Math.round(minutes * 60_000));
	const graceMs = options.graceMs ?? DEFAULT_WATCHDOG_GRACE_MS;
	if (typeof graceMs !== "number" || !Number.isFinite(graceMs) || graceMs < 0) throw stateError("invalid-watchdog-config", "watchdogGraceMs 必须是非负有限数字");
	const pollMs = options.pollIntervalMs ?? Math.min(DEFAULT_WATCHDOG_POLL_MAX_MS, Math.max(100, Math.floor(periodMs / 4)));
	if (typeof pollMs !== "number" || !Number.isFinite(pollMs) || pollMs <= 0) throw stateError("invalid-watchdog-config", "watchdogPollIntervalMs 必须是正数（毫秒）");
	const core = options.core;
	const taskStore = options.taskStore;
	const delivery = options.delivery;
	const agents = options.agents;
	const sessionQuery = options.sessionQuery;
	const now = options.now ?? (() => Date.now());
	const setTimer = options.setTimer ?? setTimeout;
	const clearTimer = options.clearTimer ?? clearTimeout;
	const logger = options.logger;

	let started = false;
	let running = false;
	let generation = 0;
	let ticking = false;
	let timer = null;
	let startedAtMs = null;
	let graceUntilMs = 0;
	let lastTickAt = null;
	let lastTickError = null;
	let states = new Map();
	let readings = new Map();

	function currentNow() {
		const value = typeof now === "function" ? now() : now;
		const date = value instanceof Date ? value : new Date(value ?? Date.now());
		if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
		return date.getTime();
	}

	function keyOf(teamId, taskId) {
		return `${teamId}\u0000${taskId}`;
	}

	function isActive(gen) {
		return running && started && generation === gen;
	}

	async function sessionReadings(sessionId) {
		const out = { live: null, status: null, recentActivity: null, contextPressure: null };
		try {
			const agent = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
			if (agent !== undefined && agent !== null) {
				out.live = true;
				out.status = typeof agent.status === "string" ? agent.status : null;
			} else {
				out.live = false;
			}
		} catch {
			out.live = null;
		}
		if (typeof sessionQuery?.observeSession === "function") {
			let obs;
			try {
				obs = await sessionQuery.observeSession(sessionId, { projectionMode: "all" });
				const values = obs?.projections?.values ?? {};
				const lastPromptAt = values.sessionListMetadata?.lastPromptAt ?? values.title?.updatedAt ?? null;
				if (typeof lastPromptAt === "number" && Number.isFinite(lastPromptAt)) out.recentActivity = new Date(lastPromptAt).toISOString();
				else if (typeof lastPromptAt === "string" && lastPromptAt !== "") out.recentActivity = lastPromptAt;
				const pressure = values.contextPressure ?? null;
				if (pressure !== null && pressure !== undefined) out.contextPressure = pressure;
			} catch {
				/* best effort readings only */
			} finally {
				try { obs?.[Symbol.dispose]?.(); } catch { /* lease */ }
			}
		}
		return out;
	}

	async function deliverReminder({ team, task, reminderNumber, nowMs, lastActiveMs, myGen }) {
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		let fresh;
		try {
			fresh = await core.getTeam(team.id);
		} catch (error) {
			return { ok: false, reason: error?.code ?? "store-error", detail: `读取团队失败：${error?.message ?? error}` };
		}
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (fresh === null || fresh === undefined) return { ok: false, reason: "team-gone" };
		const seat = fresh.roles.find((role) => role.role === "coordinator");
		const coordSession = typeof seat?.current === "string" && seat.current !== "" ? seat.current : null;
		if (coordSession === null) return { ok: false, reason: "coordinator-vacant" };
		let live;
		try {
			live = await delivery.ensureLive(coordSession, {});
		} catch (error) {
			live = { ok: false, reason: "resume-failed", detail: String(error?.message ?? error) };
		}
		// Dispose/shutdown while ensureLive was awaited: never enqueue or resurrect readings.
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (live?.ok !== true) return { ok: false, reason: live?.reason ?? "resume-failed", detail: live?.detail };
		const actualId = live.agent?.id ?? live.agent?.session?.header?.id ?? live.agent?.session?.id;
		if (actualId !== coordSession) return { ok: false, reason: "resume-id-mismatch" };
		let again;
		try {
			again = await core.getTeam(team.id);
		} catch (error) {
			return { ok: false, reason: error?.code ?? "store-error", detail: `复核团队失败：${error?.message ?? error}` };
		}
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (again === null || again === undefined) return { ok: false, reason: "team-gone" };
		const againSeat = again.roles.find((role) => role.role === "coordinator");
		if (againSeat === undefined || againSeat.current !== coordSession) return { ok: false, reason: "coordinator-changed" };
		const read = await sessionReadings(task.assigneeSessionId);
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		// FINAL freshness gate immediately before enqueue: the task must still be
		// open and its lastActiveAt must still equal the cycle basis captured when
		// this reminder was decided. An assignee send (activity) or done/abandoned
		// during any awaited step above cancels this stale reminder.
		let freshTasks;
		try {
			freshTasks = taskStore.listOpen(team);
		} catch (error) {
			return { ok: false, reason: error?.code ?? "tasks-v2-corrupt", detail: `复核任务失败：${error?.message ?? error}` };
		}
		const currentTask = freshTasks.find((entry) => entry.taskId === task.taskId);
		if (currentTask === undefined) return { ok: false, stale: true, reason: "task-closed" };
		const currentIso = typeof currentTask.lastActiveAt === "string" && currentTask.lastActiveAt !== "" ? currentTask.lastActiveAt : currentTask.startedAt;
		const currentMs = Date.parse(currentIso);
		if (!Number.isFinite(currentMs) || currentMs !== lastActiveMs) return { ok: false, stale: true, reason: "activity-refreshed" };
		const text = buildReminderText({
			team: again, task: currentTask, reminderNumber, nowMs, lastActiveMs,
			startedAtMs: Date.parse(currentTask.startedAt), minutes, readings: read,
		});
		const outcome = delivery.enqueue(live.agent, { senderId: "system:task-watchdog", text, kind: "team", teamName: again.name, fromRole: "task-watchdog" });
		if (outcome.status === "delivered") return { ok: true, mode: outcome.mode };
		return { ok: false, reason: outcome.reason ?? "enqueue-failed", detail: outcome.detail };
	}

	async function collect(nowMs, myGen) {
		let teams;
		try {
			teams = await core.listTeams();
		} catch (error) {
			lastTickError = `读取团队失败：${error?.code ?? "store-error"}: ${error?.message ?? error}`;
			return;
		}
		if (!isActive(myGen)) return;
		const nextStates = new Map();
		const nextReadings = new Map();
		const errors = [];
		const inGrace = nowMs < graceUntilMs;
		for (const team of teams) {
			let tasks;
			try {
				tasks = taskStore.listOpen(team);
			} catch (error) {
				errors.push(`${team.name}: ${error?.code ?? "tasks-v2-corrupt"}: ${error?.message ?? error}`);
				// Transient read failure for this team: preserve its previous states and
				// readings (especially lastRemindedCycle/reminderCount) so recovery in the
				// same cycle does not re-send a duplicate reminder.
				for (const [oldKey, oldState] of states) {
					const oldReading = readings.get(oldKey);
					if (oldReading !== undefined && oldReading.teamId === team.id) {
						nextStates.set(oldKey, oldState);
						nextReadings.set(oldKey, oldReading);
					}
				}
				continue;
			}
			for (const task of tasks) {
				const lastActiveIso = typeof task.lastActiveAt === "string" && task.lastActiveAt !== "" ? task.lastActiveAt : task.startedAt;
				const lastActiveMs = Date.parse(lastActiveIso);
				if (!Number.isFinite(lastActiveMs)) {
					errors.push(`${team.name}/${task.taskId}: lastActiveAt 非法`);
					continue;
				}
				const key = keyOf(team.id, task.taskId);
				let state = states.get(key);
				if (state === undefined) {
					state = { lastActiveMs, lastRemindedCycle: 0, reminderCount: 0, lastReminderAt: null, lastError: null };
				} else if (state.lastActiveMs !== lastActiveMs) {
					// Activity (assignee's own send) moved lastActiveAt: restart the cycle from the new base.
					state = { ...state, lastActiveMs, lastRemindedCycle: 0, lastError: null };
				}
				let elapsedMs = Math.max(0, nowMs - state.lastActiveMs);
				let cycle = Math.floor(elapsedMs / periodMs);
				if (cycle >= 1 && state.lastRemindedCycle !== cycle && !inGrace) {
					const outcome = await deliverReminder({ team, task, reminderNumber: state.reminderCount + 1, nowMs, lastActiveMs: state.lastActiveMs, myGen });
					// A dispose/restart during delivery invalidates this whole pass: do not
					// write states/readings (no resurrection) and do not schedule next.
					if (!isActive(myGen)) return;
					if (outcome.ok === true) {
						state = { ...state, lastRemindedCycle: cycle, reminderCount: state.reminderCount + 1, lastReminderAt: new Date(nowMs).toISOString(), lastError: null };
					} else if (outcome.stale === true) {
						// Task closed or activity refreshed during delivery: abandon this stale
						// reminder, re-read the ledger and recompute the cycle/next boundary.
						let refreshedTasks;
						try {
							refreshedTasks = taskStore.listOpen(team);
						} catch (error) {
							errors.push(`${team.name}: ${error?.code ?? "tasks-v2-corrupt"}: ${error?.message ?? error}`);
							nextStates.set(key, state);
							const previousReading = readings.get(key);
							if (previousReading !== undefined) nextReadings.set(key, previousReading);
							continue;
						}
						const refreshed = refreshedTasks.find((entry) => entry.taskId === task.taskId);
						if (refreshed === undefined) continue; // closed -> drop state/readings
						const refreshedIso = typeof refreshed.lastActiveAt === "string" && refreshed.lastActiveAt !== "" ? refreshed.lastActiveAt : refreshed.startedAt;
						const refreshedMs = Date.parse(refreshedIso);
						if (!Number.isFinite(refreshedMs)) {
							errors.push(`${team.name}/${task.taskId}: lastActiveAt 非法`);
							continue;
						}
						if (refreshedMs !== state.lastActiveMs) state = { ...state, lastActiveMs: refreshedMs, lastRemindedCycle: 0, lastError: null };
						elapsedMs = Math.max(0, nowMs - state.lastActiveMs);
						cycle = Math.floor(elapsedMs / periodMs);
					} else {
						const reason = `${outcome.reason ?? "delivery-failed"}${outcome.detail ? `: ${outcome.detail}` : ""}`;
						state = { ...state, lastError: reason };
						if (typeof logger?.warn === "function") logger.warn(`task watchdog reminder failed for ${team.name}/${task.taskId}: ${reason}`);
					}
				}
				let nextRemindMs;
				if (cycle >= 1 && state.lastRemindedCycle < cycle) {
					// Due now: waiting for startup grace or retrying a failed reminder next poll.
					nextRemindMs = inGrace ? Math.max(nowMs, graceUntilMs) : nowMs;
				} else {
					const nextCycle = state.lastRemindedCycle >= 1 ? state.lastRemindedCycle + 1 : 1;
					nextRemindMs = state.lastActiveMs + nextCycle * periodMs;
				}
				nextStates.set(key, state);
				nextReadings.set(key, {
					teamId: team.id, teamName: team.name, taskId: task.taskId, assigneeRole: task.assigneeRole, assigneeSessionId: task.assigneeSessionId,
					startedAt: task.startedAt, lastActiveAt: new Date(state.lastActiveMs).toISOString(),
					reminderCount: state.reminderCount, lastReminderAt: state.lastReminderAt, nextRemindAt: new Date(nextRemindMs).toISOString(),
					lastError: state.lastError, overdueMs: Math.max(0, nowMs - state.lastActiveMs),
					inStartupGrace: inGrace, graceUntil: new Date(graceUntilMs).toISOString(), periodMs,
				});
			}
		}
		if (!isActive(myGen)) return;
		states = nextStates;
		readings = nextReadings;
		lastTickAt = new Date(nowMs).toISOString();
		lastTickError = errors.length > 0 ? errors.join(" ; ") : null;
	}

	function scheduleNext() {
		if (!running) return;
		if (timer !== null) {
			try { clearTimer(timer); } catch { /* ignore */ }
			timer = null;
		}
		timer = setTimer(() => {
			timer = null;
			if (!running) return;
			void tickInternal(true);
		}, pollMs);
		try { timer?.unref?.(); } catch { /* fake timer handles */ }
	}

	async function tickInternal(schedule) {
		if (!started || ticking) return;
		const myGen = generation;
		ticking = true;
		try {
			await collect(currentNow(), myGen);
		} catch (error) {
			if (isActive(myGen)) lastTickError = `${error?.code ?? "error"}: ${error?.message ?? error}`;
		} finally {
			ticking = false;
			if (schedule && isActive(myGen)) scheduleNext();
		}
	}

	async function start() {
		if (started) return;
		generation += 1;
		started = true;
		running = true;
		startedAtMs = currentNow();
		graceUntilMs = startedAtMs + graceMs;
		states = new Map();
		readings = new Map();
		await tickInternal(true);
	}

	async function tick() {
		if (!started) return;
		await tickInternal(running);
	}

	function dispose() {
		running = false;
		started = false;
		generation += 1;
		ticking = false;
		if (timer !== null) {
			try { clearTimer(timer); } catch { /* ignore */ }
			timer = null;
		}
		states = new Map();
		readings = new Map();
	}

	function readingsFor(teamId) {
		return [...readings.values()].filter((entry) => entry.teamId === teamId).map((entry) => structuredClone(entry));
	}

	/**
	 * Status helper: the ledger's current lastActiveAt is authoritative. If the
	 * cache is older than the ledger (e.g. an assignee send happened after the
	 * last watchdog tick), derive a fresh reading from the ledger instead of
	 * blindly returning stale cached lastActiveAt/nextRemindAt.
	 */
	function describe(team, openTasks) {
		const cached = readingsFor(team.id);
		const nowMs = currentNow();
		return openTasks.map((task) => {
			const found = cached.find((entry) => entry.taskId === task.taskId);
			const ledgerLastActive = typeof task.lastActiveAt === "string" && task.lastActiveAt !== "" ? task.lastActiveAt : task.startedAt;
			if (found !== undefined && found.lastActiveAt === ledgerLastActive) return found;
			const ledgerMs = Date.parse(ledgerLastActive);
			const base = Number.isFinite(ledgerMs) ? ledgerMs : Date.parse(task.startedAt);
			const safeBase = Number.isFinite(base) ? base : 0;
			const inGrace = running && started && nowMs < graceUntilMs;
			let nextRemindMs = safeBase + periodMs;
			if (inGrace && nextRemindMs <= nowMs) nextRemindMs = graceUntilMs;
			return {
				teamId: team.id, teamName: team.name, taskId: task.taskId, assigneeRole: task.assigneeRole, assigneeSessionId: task.assigneeSessionId,
				startedAt: task.startedAt, lastActiveAt: new Date(safeBase).toISOString(),
				reminderCount: found?.reminderCount ?? 0, lastReminderAt: found?.lastReminderAt ?? null,
				nextRemindAt: new Date(nextRemindMs).toISOString(),
				lastError: null, overdueMs: Math.max(0, nowMs - safeBase),
				inStartupGrace: inGrace, graceUntil: inGrace || running ? new Date(graceUntilMs).toISOString() : null, periodMs,
			};
		});
	}

	return {
		start, tick, dispose, readingsFor, describe,
		minutes, periodMs, graceMs, pollMs,
		get running() { return running; },
		get startedAt() { return startedAtMs === null ? null : new Date(startedAtMs).toISOString(); },
		get graceUntil() { return new Date(graceUntilMs).toISOString(); },
		get lastTickAt() { return lastTickAt; },
		get lastTickError() { return lastTickError; },
	};
}
