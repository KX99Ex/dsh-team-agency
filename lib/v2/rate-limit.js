// 0.10.2 Step 3a — in-team send rate limiting (send only).
//
// Lightweight per-sender sliding window kept in memory (reset on restart is
// acceptable per spec). Each target costs one token: a roles[]/broadcast send
// consumes one per target; targets over the limit are refused `rate-limited`
// BEFORE ensureLive/resume (never woken, never delivered), while remaining
// legal targets continue. phone/task/handoff tools are not limited here.
//
// Defaults: 30 targets per 60_000 ms window; configurable via createV2Runtime
// options.sendRateLimit {limit, windowMs}. Clock is injectable for tests.

import { stateError } from "../state-io.js";

export const DEFAULT_SEND_RATE_LIMIT = Object.freeze({ limit: 30, windowMs: 60_000 });

export function createSendRateLimiter(options = {}) {
	const limit = options.limit ?? DEFAULT_SEND_RATE_LIMIT.limit;
	const windowMs = options.windowMs ?? DEFAULT_SEND_RATE_LIMIT.windowMs;
	if (!Number.isInteger(limit) || limit < 1) throw stateError("invalid-rate-limit", "send rate limit 必须是正整数");
	if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0) throw stateError("invalid-rate-limit", "send rate limit windowMs 必须是正数（毫秒）");
	const now = options.now ?? (() => Date.now());
	const hits = new Map();

	function currentNow() {
		const value = typeof now === "function" ? now() : now;
		const date = value instanceof Date ? value : new Date(value ?? Date.now());
		if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
		return date.getTime();
	}

	function prune(sender, at) {
		const list = hits.get(sender);
		if (list === undefined) return [];
		const kept = list.filter((stamp) => stamp > at - windowMs);
		if (kept.length === 0) hits.delete(sender);
		else if (kept.length !== list.length) hits.set(sender, kept);
		return kept;
	}

	/**
	 * Try to consume one token for `sender`. Returns true when allowed (token
	 * consumed) or false when the sliding window is full (no token consumed).
	 */
	function tryConsume(sender) {
		if (typeof sender !== "string" || sender === "") return false;
		const at = currentNow();
		const kept = prune(sender, at);
		if (kept.length >= limit) return false;
		kept.push(at);
		hits.set(sender, kept);
		return true;
	}

	function remaining(sender) {
		if (typeof sender !== "string" || sender === "") return limit;
		const kept = prune(sender, currentNow());
		return Math.max(0, limit - kept.length);
	}

	function reset(sender) {
		if (sender === undefined) hits.clear();
		else hits.delete(sender);
	}

	return { limit, windowMs, tryConsume, remaining, reset };
}
