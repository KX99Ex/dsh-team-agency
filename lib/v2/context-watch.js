// 0.10.2 Step 3b — context watermark watch for handoff-alert teams.
//
// Scope: teams with contextMode "handoff-alert" (compact teams are never
// watched). Default thresholdPercent=70 (integer 1..99), default roles="all"
// (all incumbent non-coordinator roles); coordinator is never in scope.
//
// Reading: ONLY active sessions (agents.get(sessionId) present) are read.
// Preferred source is sessionProjections.getProjections(agent.session,
// ["contextPressure","modelSelection"]) (live wire view, DSH 0.4.0-rc.1);
// fallback is sessionQuery.observeSession(id,{projectionMode:"all"}) for the
// same live session. Cold sessions are skipped entirely — observeSession also
// returns historical snapshots for them, which must never be treated as live
// pressure. A failed turn exposing only {surfaceTokens} (no
// contextWindow/pressureTokens) is "no reading", never 0% pressure.
//
// Validation (source ruling): W = contextPressure.contextWindow;
// A = ceil(W * p / 100); T = floor(min(W * r, W - H)), r/H from the
// dsh-compaction-basic config/model override when readable (defaults
// r=0.9, H=32768). Valid iff 0 < A and 100*A + 5*W < 100*T (i.e. the
// threshold keeps a 5-percentage-point margin below the compaction point).
// The threshold is validated on set against all currently active visible
// windows; without any visible window it may be stored. At runtime an invalid
// window/policy yields NO alert and is surfaced as invalid-threshold in status.
//
// Alerting: an active in-scope session with pressureTokens >= A alerts the
// team's current coordinator through the public delivery layer at most once
// per "tier". Tier 1 is the crossing of A; each additional 5% of W above A is
// another tier. A lower reading lowers the recorded tier (so rising again
// re-alerts); dropping below A resets to 0 (so a new crossing re-alerts). A
// role's incumbent change or a contextWatch config change resets the tier.
// Delivery failures never throw and never mark the tier alerted; they are
// recorded and retried on the next poll. No automatic replacement: the alert
// only suggests handoff/prepare + set-role after the user confirms.
//
// Timer: runtime-internal poll via injectable setTimer/clearTimer and clock
// `now`; dispose() bumps the generation, clears the timer and state, and all
// awaited delivery steps check the generation so a disposed watcher never
// enqueues.

import { stateError } from "../state-io.js";

export const DEFAULT_CONTEXT_THRESHOLD_PERCENT = 70;
export const CONTEXT_MARGIN_PERCENT = 5;
export const CONTEXT_TIER_STEP_PERCENT = 5;
export const DEFAULT_COMPACTION_RATIO = 0.9;
export const DEFAULT_COMPACTION_HEADROOM_TOKENS = 32768;
export const DEFAULT_CONTEXT_WATCH_POLL_MS = 30_000;

function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}

export function computeContextThresholds({ contextWindow, thresholdPercent, thresholdRatio = DEFAULT_COMPACTION_RATIO, headroomTokens = DEFAULT_COMPACTION_HEADROOM_TOKENS } = {}) {
	const W = contextWindow;
	const p = thresholdPercent;
	const r = finiteNumber(thresholdRatio) && thresholdRatio > 0 && thresholdRatio <= 1 ? thresholdRatio : DEFAULT_COMPACTION_RATIO;
	const H = finiteNumber(headroomTokens) && headroomTokens >= 0 ? headroomTokens : DEFAULT_COMPACTION_HEADROOM_TOKENS;
	const base = { contextWindow: finiteNumber(W) ? W : null, thresholdPercent: p, thresholdRatio: r, headroomTokens: H, A: null, T: null, tierStepTokens: null, valid: false, reason: null };
	if (!finiteNumber(W) || W <= 0) return { ...base, reason: "invalid-window" };
	if (!Number.isInteger(p) || p <= 0 || p >= 100) return { ...base, reason: "invalid-threshold-percent" };
	const A = Math.ceil((W * p) / 100);
	const T = Math.floor(Math.min(W * r, W - H));
	const tierStepTokens = Math.max(1, Math.ceil((W * CONTEXT_TIER_STEP_PERCENT) / 100));
	const withValues = { ...base, A, T, tierStepTokens };
	if (!Number.isFinite(A) || !Number.isFinite(T) || T <= 0) return { ...withValues, reason: "invalid-compaction-point" };
	if (!(A > 0 && 100 * A + CONTEXT_MARGIN_PERCENT * W < 100 * T)) return { ...withValues, reason: "invalid-threshold" };
	return { ...withValues, valid: true, reason: null };
}

/**
 * Resolve effective compaction policy from the dsh-compaction-basic resolved
 * config (when readable) and an optional per-model modelPolicies override.
 * Falls back to r=0.9, H=32768 when the config is unavailable (E3: the real
 * preset isolate is not always reachable from the plugin root context).
 */
export function resolveCompactionPolicy(config, modelSelection) {
	const baseRatio = finiteNumber(config?.thresholdRatio) && config.thresholdRatio > 0 && config.thresholdRatio <= 1 ? config.thresholdRatio : DEFAULT_COMPACTION_RATIO;
	const baseHead = finiteNumber(config?.headroomTokens) && config.headroomTokens >= 0 ? config.headroomTokens : DEFAULT_COMPACTION_HEADROOM_TOKENS;
	let thresholdRatio = baseRatio;
	let headroomTokens = baseHead;
	let source = config !== null && config !== undefined ? "config" : "default";
	const selection = modelSelection?.lastUsed ?? modelSelection?.next ?? modelSelection;
	const provider = selection?.provider;
	const model = selection?.model;
	if (typeof provider === "string" && typeof model === "string" && Array.isArray(config?.modelPolicies)) {
		const policy = config.modelPolicies.find((entry) => entry?.provider === provider && entry?.model === model);
		if (policy !== undefined) {
			let overridden = false;
			if (finiteNumber(policy.thresholdRatio) && policy.thresholdRatio > 0 && policy.thresholdRatio <= 1) { thresholdRatio = policy.thresholdRatio; overridden = true; }
			if (finiteNumber(policy.headroomTokens) && policy.headroomTokens >= 0) { headroomTokens = policy.headroomTokens; overridden = true; }
			if (overridden) source = "model-policy";
		}
	}
	return { thresholdRatio, headroomTokens, source };
}

function watchOf(team) {
	const watch = team?.contextWatch;
	const thresholdPercent = Number.isInteger(watch?.thresholdPercent) && watch.thresholdPercent > 0 && watch.thresholdPercent < 100
		? watch.thresholdPercent
		: DEFAULT_CONTEXT_THRESHOLD_PERCENT;
	const roles = watch?.roles === "all" || Array.isArray(watch?.roles) ? watch.roles : "all";
	return { thresholdPercent, roles };
}

function scopeRoles(team, watch) {
	const seats = Array.isArray(team?.roles) ? team.roles : [];
	if (watch.roles === "all") return seats.filter((seat) => seat.role !== "coordinator");
	const wanted = new Set(watch.roles);
	return seats.filter((seat) => seat.role !== "coordinator" && wanted.has(seat.role));
}

function signatureOf(team, watch) {
	return `${team.id}|${team.contextMode}|${watch.thresholdPercent}|${JSON.stringify(watch.roles)}`;
}

function keyOf(teamId, role) {
	return `${teamId}\u0000${role}`;
}

function fmtPercent(value) {
	return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "?";
}

function buildAlertText({ team, watch, read, th, alertNumber, nowMs, tier }) {
	return [
		`【上下文水位预警 · 第 ${alertNumber} 次】团队 ${team.name} · 角色 ${read.role}（会话 ${read.sessionId}）`,
		`- 当前水位：${read.pressureTokens} tokens / 窗口 W=${read.contextWindow}（${fmtPercent(read.percent)}%）`,
		`- 预警阈值：${watch.thresholdPercent}%（A=${th.A} tokens）；压缩点 T=${th.T} tokens（压缩策略 r=${th.thresholdRatio}，H=${th.headroomTokens}；留 5 个百分点余量）`,
		`- 本次档位：第 ${tier} 档（阈值之上每 ${th.tierStepTokens} tokens 为一档；只在越线或上涨到更高档时提醒）`,
		`- 已提醒次数：第 ${alertNumber} 次；提醒时间：${new Date(nowMs).toISOString()}`,
		"- 建议：请 coordinator 联系该角色准备 handoff 交接（team_agency_handoff），并与用户在对话中确认后用 team_agency_team set-role 换人。自动换人首版默认关闭，本提醒不会自动换人；旧会话不删除。",
	].join("\n");
}

export function createContextWatcher(options = {}) {
	const core = options.core;
	const agents = options.agents;
	const sessionQuery = options.sessionQuery;
	const sessionProjections = options.sessionProjections;
	const delivery = options.delivery;
	const get = options.get;
	const now = options.now ?? (() => Date.now());
	const setTimer = options.setTimer ?? setTimeout;
	const clearTimer = options.clearTimer ?? clearTimeout;
	const logger = options.logger;
	const pollMs = options.pollIntervalMs ?? DEFAULT_CONTEXT_WATCH_POLL_MS;
	if (!finiteNumber(pollMs) || pollMs <= 0) throw stateError("invalid-context-watch-config", "contextWatchPollIntervalMs 必须是正数（毫秒）");
	const getCompactionConfig = typeof options.getCompactionConfig === "function"
		? options.getCompactionConfig
		: () => {
			try {
				const service = typeof get === "function" ? get("compaction") : undefined;
				return service?.config ?? null;
			} catch {
				return null;
			}
		};

	let started = false;
	let running = false;
	let generation = 0;
	let ticking = false;
	let timer = null;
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

	function isActive(gen) {
		return running && started && generation === gen;
	}

	function policyFor(modelSelection) {
		try {
			return resolveCompactionPolicy(getCompactionConfig(), modelSelection);
		} catch {
			return { thresholdRatio: DEFAULT_COMPACTION_RATIO, headroomTokens: DEFAULT_COMPACTION_HEADROOM_TOKENS, source: "default" };
		}
	}

	async function readSessionPressure(sessionId) {
		let agent;
		try {
			agent = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
		} catch {
			agent = undefined;
		}
		if (agent === undefined || agent === null) return { live: false, available: false, contextWindow: null, pressureTokens: null, percent: null, modelSelection: null, source: null, reason: "cold" };
		let values = null;
		let source = null;
		let readError = null;
		if (typeof sessionProjections?.getProjections === "function" && agent.session !== undefined) {
			try {
				const view = await sessionProjections.getProjections(agent.session, ["contextPressure", "modelSelection"]);
				const candidate = view !== null && typeof view === "object" && view.values !== undefined ? view.values : view;
				if (candidate !== null && typeof candidate === "object") { values = candidate; source = "projections"; }
			} catch (error) {
				readError = String(error?.message ?? error);
			}
		}
		if (values === null && typeof sessionQuery?.observeSession === "function") {
			let obs;
			try {
				obs = await sessionQuery.observeSession(sessionId, { projectionMode: "all" });
				const candidate = obs?.projections?.values ?? null;
				if (candidate !== null && typeof candidate === "object") { values = candidate; source = "observeSession"; }
			} catch (error) {
				readError = String(error?.message ?? error);
			} finally {
				try { obs?.[Symbol.dispose]?.(); } catch { /* lease */ }
			}
		}
		if (values === null) return { live: true, available: false, contextWindow: null, pressureTokens: null, percent: null, modelSelection: null, source: null, reason: readError ?? "unavailable" };
		const pressure = values.contextPressure ?? null;
		const contextWindow = finiteNumber(pressure?.contextWindow) && pressure.contextWindow > 0 ? pressure.contextWindow : null;
		const pressureTokens = finiteNumber(pressure?.pressureTokens) && pressure.pressureTokens >= 0 ? pressure.pressureTokens : null;
		const available = contextWindow !== null && pressureTokens !== null;
		return {
			live: true, available, contextWindow, pressureTokens,
			percent: available ? (pressureTokens / contextWindow) * 100 : null,
			modelSelection: values.modelSelection ?? null, source,
			reason: available ? null : (contextWindow === null ? "no-window" : "no-pressure-tokens"),
		};
	}

	async function evaluateReadings(team) {
		const watch = watchOf(team);
		const rows = [];
		const coldRoles = [];
		const errors = [];
		if (team?.contextMode !== "handoff-alert") return { watch, rows, coldRoles, errors };
		for (const seat of scopeRoles(team, watch)) {
			const sessionId = typeof seat.current === "string" && seat.current !== "" ? seat.current : null;
			if (sessionId === null) continue; // vacant roles are out of scope
			const read = await readSessionPressure(sessionId);
			if (read.live !== true) {
				coldRoles.push(seat.role);
				continue;
			}
			const policy = policyFor(read.modelSelection);
			const th = read.contextWindow !== null
				? computeContextThresholds({ contextWindow: read.contextWindow, thresholdPercent: watch.thresholdPercent, ...policy })
				: { contextWindow: null, A: null, T: null, tierStepTokens: null, thresholdRatio: policy.thresholdRatio, headroomTokens: policy.headroomTokens, valid: false, reason: "no-window" };
			let above = false;
			let tier = 0;
			if (read.available && th.valid) {
				if (read.pressureTokens >= th.A) {
					above = true;
					tier = 1 + Math.floor((read.pressureTokens - th.A) / th.tierStepTokens);
				}
			}
			rows.push({
				teamId: team.id, teamName: team.name, role: seat.role, sessionId, live: true,
				available: read.available, contextWindow: read.contextWindow, pressureTokens: read.pressureTokens, percent: read.percent,
				modelSelection: read.modelSelection, source: read.source, readReason: read.reason,
				thresholdPercent: watch.thresholdPercent, thresholdRatio: policy.thresholdRatio, headroomTokens: policy.headroomTokens, policySource: policy.source,
				A: th.A, T: th.T, tierStepTokens: th.tierStepTokens, valid: th.valid, invalidReason: th.valid ? null : th.reason,
				above, tier,
			});
		}
		return { watch, rows, coldRoles, errors };
	}

	async function deliverAlert({ team, watch, row, state, myGen, nowMs }) {
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		let fresh;
		try {
			fresh = await core.getTeam(team.id);
		} catch (error) {
			return { ok: false, reason: error?.code ?? "store-error", detail: `读取团队失败：${error?.message ?? error}` };
		}
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (fresh === null || fresh === undefined) return { ok: false, reason: "team-gone" };
		if (fresh.contextMode !== "handoff-alert") return { ok: false, stale: true, reason: "mode-compact" };
		const freshWatch = watchOf(fresh);
		if (signatureOf(fresh, freshWatch) !== state.signature) return { ok: false, stale: true, reason: "config-changed" };
		const seat = fresh.roles.find((entry) => entry.role === row.role);
		if (seat === undefined || seat.current !== row.sessionId) return { ok: false, stale: true, reason: "role-changed" };
		const coordSeat = fresh.roles.find((entry) => entry.role === "coordinator");
		const coordSession = typeof coordSeat?.current === "string" && coordSeat.current !== "" ? coordSeat.current : null;
		if (coordSession === null) return { ok: false, reason: "coordinator-vacant" };
		let live;
		try {
			live = await delivery.ensureLive(coordSession, {});
		} catch (error) {
			live = { ok: false, reason: "resume-failed", detail: String(error?.message ?? error) };
		}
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
		if (again.contextMode !== "handoff-alert") return { ok: false, stale: true, reason: "mode-compact" };
		const againWatch = watchOf(again);
		if (signatureOf(again, againWatch) !== state.signature) return { ok: false, stale: true, reason: "config-changed" };
		const againSeat = again.roles.find((entry) => entry.role === row.role);
		if (againSeat === undefined || againSeat.current !== row.sessionId) return { ok: false, stale: true, reason: "role-changed" };
		const againCoord = again.roles.find((entry) => entry.role === "coordinator");
		if (againCoord === undefined || againCoord.current !== coordSession) return { ok: false, stale: true, reason: "coordinator-changed" };
		// Final freshness gate: re-read the live pressure and re-evaluate right
		// before enqueue; a pressure drop below the currently alerted tier or an
		// invalid window/policy cancels the stale alert.
		const freshRead = await readSessionPressure(row.sessionId);
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (freshRead.live !== true) return { ok: false, stale: true, reason: "session-cold" };
		if (!freshRead.available) return { ok: false, reason: "reading-unavailable" };
		const policy = policyFor(freshRead.modelSelection);
		const th = computeContextThresholds({ contextWindow: freshRead.contextWindow, thresholdPercent: againWatch.thresholdPercent, ...policy });
		const freshView = (tier, valid) => ({
			available: freshRead.available, contextWindow: freshRead.contextWindow, pressureTokens: freshRead.pressureTokens, percent: freshRead.percent,
			modelSelection: freshRead.modelSelection, source: freshRead.source, readReason: freshRead.reason,
			thresholdPercent: againWatch.thresholdPercent, thresholdRatio: policy.thresholdRatio, headroomTokens: policy.headroomTokens, policySource: policy.source,
			A: th.A, T: th.T, tierStepTokens: th.tierStepTokens, valid, invalidReason: valid ? null : th.reason, above: valid && tier > 0, tier,
		});
		if (!th.valid) return { ok: false, stale: true, reason: "invalid-threshold", finalTier: 0, fresh: freshView(0, false) };
		const freshTier = freshRead.pressureTokens >= th.A ? 1 + Math.floor((freshRead.pressureTokens - th.A) / th.tierStepTokens) : 0;
		// A real, readable pressure drop (including below A -> tier 0) cancels the
		// stale alert AND carries the actual final reading/tier back so collect can
		// reset the dedup baseline; otherwise a later genuine re-crossing would be
		// swallowed by the old higher tier.
		if (freshTier <= state.tier) return { ok: false, stale: true, reason: "pressure-dropped", finalTier: freshTier, fresh: freshView(freshTier, true) };
		// A role swap / config change can also happen while the final pressure
		// read is awaited: re-validate the team one last time immediately before
		// building the message and enqueueing (no further await before enqueue).
		let finalTeam;
		try {
			finalTeam = await core.getTeam(team.id);
		} catch (error) {
			return { ok: false, reason: error?.code ?? "store-error", detail: `最终复核团队失败：${error?.message ?? error}` };
		}
		if (!isActive(myGen)) return { ok: false, stale: true, disposed: true, reason: "disposed" };
		if (finalTeam === null || finalTeam === undefined || finalTeam.contextMode !== "handoff-alert") return { ok: false, stale: true, reason: "team-changed" };
		const finalWatch = watchOf(finalTeam);
		if (signatureOf(finalTeam, finalWatch) !== state.signature) return { ok: false, stale: true, reason: "config-changed" };
		const finalSeat = finalTeam.roles.find((entry) => entry.role === row.role);
		if (finalSeat === undefined || finalSeat.current !== row.sessionId) return { ok: false, stale: true, reason: "role-changed" };
		const finalCoord = finalTeam.roles.find((entry) => entry.role === "coordinator");
		if (finalCoord === undefined || finalCoord.current !== coordSession) return { ok: false, stale: true, reason: "coordinator-changed" };
		const alertNumber = state.alertCount + 1;
		const text = buildAlertText({
			team: finalTeam, watch: finalWatch,
			read: { role: row.role, sessionId: row.sessionId, pressureTokens: freshRead.pressureTokens, contextWindow: freshRead.contextWindow, percent: freshRead.percent },
			th, alertNumber, nowMs: currentNow(), tier: freshTier,
		});
		const outcome = delivery.enqueue(live.agent, { senderId: "system:context-watch", text, kind: "team", teamName: finalTeam.name, fromRole: "context-watch" });
		if (outcome.status === "delivered") return { ok: true, mode: outcome.mode, tier: freshTier };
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
		for (const team of teams) {
			if (team?.contextMode !== "handoff-alert") continue;
			const evaluated = await evaluateReadings(team);
			if (!isActive(myGen)) return;
			errors.push(...evaluated.errors.map((entry) => `${team.name}: ${entry}`));
			const watch = evaluated.watch;
			const signature = signatureOf(team, watch);
			for (const row of evaluated.rows) {
				let displayRow = row;
				const key = keyOf(team.id, row.role);
				let state = states.get(key);
				if (state === undefined) state = { sessionId: row.sessionId, signature, tier: 0, alertCount: 0, lastAlertAt: null, lastError: null };
				if (state.sessionId !== row.sessionId || state.signature !== signature) {
					// Role incumbent change (new session) or contextWatch config change: new baseline.
					state = { ...state, sessionId: row.sessionId, signature, tier: 0, lastError: null };
				}
				if (!row.available) {
					// No reading (e.g. failed turn exposing only {surfaceTokens}): this is
					// NOT a pressure drop. Keep the recorded tier/dedup state unchanged so
					// the same pressure returning later does not re-alert.
					state = { ...state };
				} else if (!row.valid) {
					// Window/policy invalid: no alert, and keep the tier too (not a real
					// fallback). Only a readable pressure below A (or receding a tier) may
					// reset the dedup baseline.
					state = { ...state, lastError: `invalid-threshold: ${row.invalidReason ?? "invalid"}` };
				} else {
					if (state.lastError !== null) state = { ...state, lastError: null };
					if (row.tier <= 0) {
						// Readable pressure dropped below A: reset the crossing so a later rise alerts again.
						state = { ...state, tier: 0, lastError: null };
					} else if (row.tier > state.tier) {
						const outcome = await deliverAlert({ team, watch, row, state, myGen, nowMs });
						if (!isActive(myGen)) return;
						if (outcome.ok === true) {
							// The pressure may have moved to another tier while ensureLive was
							// awaited: record the tier that was actually delivered (outcome.tier),
							// not the stale pre-delivery row.tier.
							const deliveredTier = Number.isInteger(outcome.tier) ? outcome.tier : row.tier;
							state = { ...state, tier: deliveredTier, alertCount: state.alertCount + 1, lastAlertAt: new Date(nowMs).toISOString(), lastError: null };
						} else if (outcome.stale === true) {
							// Role/config/pressure changed (or disposed, handled above): abandon
							// this stale alert without counting it; next tick re-evaluates.
							state = { ...state, lastError: null };
							if (outcome.fresh !== undefined) {
								// Adopt the actual final valid reading/tier (pressure-dropped) or
								// record the invalid window; resetting to the real lower/zero
								// tier so a later true crossing alerts again.
								const fresh = outcome.fresh;
								if (fresh.valid === true) {
									const finalTier = Number.isInteger(outcome.finalTier) ? outcome.finalTier : (Number.isInteger(fresh.tier) ? fresh.tier : 0);
									state = { ...state, tier: finalTier, lastError: null };
								} else {
									state = { ...state, lastError: `invalid-threshold: ${fresh.invalidReason ?? "invalid"}` };
								}
								displayRow = { ...row, ...fresh };
							}
						} else {
							const reason = `${outcome.reason ?? "delivery-failed"}${outcome.detail ? `: ${outcome.detail}` : ""}`;
							state = { ...state, lastError: reason };
							if (typeof logger?.warn === "function") logger.warn(`context watch alert failed for ${team.name}/${row.role}: ${reason}`);
						}
					} else if (row.tier < state.tier) {
						// Still above A but pressure receded to a lower tier: record the lower
						// tier so rising again alerts again.
						state = { ...state, tier: row.tier, lastError: null };
					}
				}
				nextStates.set(key, state);
				nextReadings.set(key, {
					...displayRow, tier: state.tier, alertCount: state.alertCount, lastAlertAt: state.lastAlertAt, lastError: state.lastError,
				});
			}
			// Preserve dedup state for in-scope roles that produced no live row this
			// tick (cold session or temporarily vacant): being cold/vacant is not a
			// pressure drop, so a later live reading at the same tier must not re-alert.
			// Removed roles / roles leaving scope are dropped (a later re-add changes
			// the config signature or incumbent and resets naturally).
			const processedKeys = new Set(evaluated.rows.map((row) => keyOf(team.id, row.role)));
			const inScopeRoles = new Set(scopeRoles(team, watch).map((seat) => seat.role));
			const keyPrefix = `${team.id}\u0000`;
			for (const [oldKey, oldState] of states) {
				if (!oldKey.startsWith(keyPrefix) || processedKeys.has(oldKey)) continue;
				const roleName = oldKey.slice(keyPrefix.length);
				if (!inScopeRoles.has(roleName)) continue;
				nextStates.set(oldKey, oldState);
				const oldReading = readings.get(oldKey);
				if (oldReading !== undefined) nextReadings.set(oldKey, oldReading);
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

	/**
	 * Validate a candidate threshold against every currently active, visible
	 * in-scope window of the team. Throws invalid-threshold (zero write) when
	 * any live window violates the 5-percentage-point margin. No live window
	 * with a readable contextWindow -> allowed to store.
	 */
	async function validateTeamThreshold(team, candidateWatch) {
		const watch = { thresholdPercent: candidateWatch.thresholdPercent, roles: candidateWatch.roles ?? "all" };
		let checked = 0;
		for (const seat of scopeRoles(team, watch)) {
			const sessionId = typeof seat.current === "string" && seat.current !== "" ? seat.current : null;
			if (sessionId === null) continue;
			const read = await readSessionPressure(sessionId);
			if (read.live !== true || read.contextWindow === null) continue;
			checked += 1;
			const policy = policyFor(read.modelSelection);
			const th = computeContextThresholds({ contextWindow: read.contextWindow, thresholdPercent: watch.thresholdPercent, ...policy });
			if (!th.valid) {
				const pctT = typeof th.T === "number" && th.T > 0 ? ((th.T / read.contextWindow) * 100).toFixed(2) : "?";
				throw stateError(
					"invalid-threshold",
					`阈值 ${watch.thresholdPercent}% 对活动角色 ${seat.role}（会话 ${sessionId}）的窗口 W=${read.contextWindow} 不合法：A=${th.A ?? "?"}，T=${th.T ?? "?"}（压缩点约 ${pctT}%）；要求 0 < A 且 A < T − 5%·W（即 p < ${pctT} − 5）。请降低 thresholdPercent。`,
				);
			}
		}
		return { checked };
	}

	/**
	 * Fresh status snapshot for one team (read-only, no alert/no state write).
	 * Only active in-scope sessions get rows; cold sessions are listed
	 * separately and never reported as live readings.
	 */
	async function describeTeam(team) {
		if (team?.contextMode !== "handoff-alert") return { thresholdPercent: null, roles: null, rows: [], coldRoles: [], errors: [] };
		const evaluated = await evaluateReadings(team);
		const rows = evaluated.rows.map((row) => {
			const state = states.get(keyOf(team.id, row.role));
			const sameSession = state !== undefined && state.sessionId === row.sessionId && state.signature === signatureOf(team, evaluated.watch);
			return {
				...row,
				alertCount: sameSession ? state.alertCount : 0,
				lastAlertAt: sameSession ? state.lastAlertAt : null,
				lastError: sameSession ? state.lastError : null,
			};
		});
		return { thresholdPercent: evaluated.watch.thresholdPercent, roles: evaluated.watch.roles, rows, coldRoles: evaluated.coldRoles, errors: evaluated.errors };
	}

	function readingsFor(teamId) {
		return [...readings.values()].filter((entry) => entry.teamId === teamId).map((entry) => structuredClone(entry));
	}

	return {
		start, tick, dispose, describeTeam, validateTeamThreshold, readSessionPressure, readingsFor,
		thresholds: computeContextThresholds, pollMs,
		get running() { return running; },
		get lastTickAt() { return lastTickAt; },
		get lastTickError() { return lastTickError; },
	};
}
