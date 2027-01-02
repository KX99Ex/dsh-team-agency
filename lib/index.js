// dsh-team-agency 0.10.2 — host entry.
//
// The v2 runtime is the ONLY host implementation and is always active: there is
// no environment flag, and no legacy 0.10.1 tools, routes, watchdogs, forensics,
// periodic services or client panel are registered or loaded.
//
// Data lives in the new files only:
//   $DSH_HOME/team-agency/teams-v2.json   (teams; one-time migration from the
//                                          legacy policy.json is read-only and
//                                          happens automatically on first start)
//   $DSH_HOME/team-agency/auth-v2.json    (phone authorization)
//   $DSH_HOME/team-agency/duty-snapshots-v2.json
//   <teamRoot>/tasks-v2.jsonl, handoff-v2.jsonl, blocks-v2.json, handoff/
// Legacy policy.json is only read once by the migration when teams-v2.json is
// absent; legacy tasks.md/decisions.md/roster.md/handoff-*.md are never read,
// modified or deleted and stay on disk.

import { applyV2 } from "./v2/plugin.js";

/** Stable Cordis plugin name. */
const name = "dsh-team-agency";

/**
 * Services required before activation: the eight v2 tools, the session query
 * used for liveness/resume and the live agent registry used by delivery.
 * Everything else (userQuestions, compaction, systemPrompt, ...) is resolved
 * lazily at runtime and degrades gracefully when absent.
 */
const inject = ["tools", "sessionQuery", "agents"];

/** Host plugin body: the v2 runtime only (task-watchdog + context-watch start
 * inside ctx.effect, all eight tools register through ctx.tools.register). */
function apply(ctx) {
	return applyV2(ctx);
}

export { apply, inject, name };
