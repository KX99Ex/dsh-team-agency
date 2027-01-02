# dsh-team-agency 0.10.2

A team of agents — multi-session team collaboration for **DeepSeek Harness (dsh)**, maintained fork of `dsh-team-link`.

0.10.2 is the **v2-only** release line. The host plugin registers exactly **8 tools** and no longer contains the 0.10.1 tool surface, HTTP routes/panel, watchdogs, forensics, lifecycle timers or web client bundle. **No environment flag is needed**: installing/loading the plugin always enters the v2 runtime (`lib/index.js` → `applyV2`).

- **Host entry**: [`lib/index.js`](lib/index.js) (`apply` / `inject` / `name`), tested against DSH **0.4.0-rc.1**.
- **Runtime modules**: [`lib/v2/`](lib/v2) (21 files) + shared helpers [`lib/shared.js`](lib/shared.js), [`lib/state-io.js`](lib/state-io.js).
- **No web client half**: `lib/client.js`, `./client` export and the old panel are gone.
- **Node.js**: `>=22`. **DSH**: `>=0.4.0-rc.1`.
- **Runtime dependencies**: none (only host-provided `@deepseek-ai/dsh-tools` and `@deepseek-ai/cordis` peers).

## Install / activation

```powershell
dsh plugin --profile web add dsh-team-agency   # or a local link/path to this checkout
# restart the profile; no TEAM_AGENCY_V2 variable is read
```

`package.json` ships `lib/`, `cordis.patch.yml`, licenses, README, CHANGELOG and `docs/`. The bundle patch only inserts this package's own row (`id: team-agency`, `name: 'dsh-team-agency'`) — the upstream `session-reference` service already ships with the desktop shell. On load, `applyV2` registers the 8 tools, starts the **task watchdog** and **context watch** inside `ctx.effect`, and registers the optional role-duty prompt section through `ctx.inject(["systemPrompt"], ...)`; unloading disposes the timers and sections.

## Data files and one-time migration

New layout (`$DSH_HOME/team-agency/`):

| File | Content |
| --- | --- |
| `teams-v2.json` | teams/roles/contextWatch (`dsh-team-agency/teams-v2`) |
| `auth-v2.json` | out-of-team phone grants (empty on first v2 start — old pairs/trustedSenders/blocks are not migrated) |
| `duty-snapshots-v2.json` | role-duty snapshot per bound session |
| `<teamRoot>/tasks-v2.jsonl` | append-only task ledger (events start/delivery/done/abandon/activity) |
| `<teamRoot>/handoff-v2.jsonl`, `<teamRoot>/handoff/` | handoff QC log + AGC documents |
| `<teamRoot>/blocks-v2.json` | temporary mute records |

**One-time automatic migration** (in `lib/v2/migrate.js`, called by `createV2Runtime` before the team core reads anything):

- Trigger: `teams-v2.json` **does not exist** and the legacy `$DSH_HOME/team-agency/policy.json` exists. `policy.json` is opened **read-only** for this one migration and never modified.
- Extract active `policy.teams`: `name`, `roles` (`role`, `current`, `history`; role-level `pending`/`provisional`/`recoveries`/rotation fields are dropped), `createdAt`. The old `workspace` field is the parent workspace; the real old blackboard root is `<workspace>/team/<name>`, so `teamRoot` is normalized from that path (e.g. `D:\DSH_Workspace` + `lanyi-test` → `D:\DSH_Workspace\team\lanyi-test`). Nothing is hard-coded.
- Coordinator is that team's `coordinator` current session. Defaults: `topology:{mode:"all"}`, `contextMode:"compact"` (old teams had no context preference, so watermarks stay off; compact teams carry no `contextWatch` — a handoff-alert team normalizes to `{thresholdPercent:70, roles:"all"}`), `instructions:""`, `duty:""`. Old pending/provisional creations, pairs, trusted senders, blocks, watchdogs, alerting, rotation backups are **not** migrated.
- **Pre-write validation**: teamRoot uniqueness is checked **after** the `<workspace>/team/<name>` mapping (two teams sharing one legacy workspace but mapping to different roots are accepted; a genuine mapped-root collision fails closed). Every team must have a non-vacant coordinator; each incumbent role must have exactly one open history entry whose session equals `current`; a vacant role must have no open entry; whitespace-only/untrimmed current is rejected. The final document is also validated with the same strict shape checks used for reading `teams-v2.json`. Any failure → `invalid-legacy-team` (etc.) with **no teams-v2.json written**, so the next start retries the same rejection instead of reading a poisoned store as `store-corrupt`.
- The write is atomic and **no-replace**: temp file in the same directory + full write loop + fsync + close, then a hard link (`linkSync(tmp, target)`) publishes it. If another start already published a `teams-v2.json` (even in the final check-to-publish window), `linkSync` fails with `EEXIST`: the loser discards its temp file, reports `already-initialized`, and never overwrites the winner's bytes or team ids. There is no exists-check→rename overwrite window; concurrent migration regression is covered by `v2-migrate-concurrent-no-replace`. **Hard-link prerequisite**: `linkSync` no-replace publishing relies on the `DSH_HOME` volume supporting hard links (NTFS/ReFS etc.); FAT/exFAT and some network drives do not support them, in which case the migration fails closed and the plugin does not activate. If `teams-v2.json` exists (even if corrupt) the legacy file is not read and nothing is rewritten; a corrupt v2 store fails closed (`store-corrupt`).
- Missing legacy policy → v2 starts empty without creating a file. Valid legacy policy with no active teams → `teams-v2.json` is initialized with `teams: []`. A corrupt legacy policy fails closed: no `teams-v2.json` is written and the error is raised (`invalid-legacy-policy` / `invalid-legacy-team` / …).
- Legacy `tasks.md`, `decisions.md`, `roster.md`, `handoff-*.md` are **never read, written or deleted**; they stay on disk. New `tasks-v2.jsonl` starts at `t-1` and `handoff/` at `h-1` — no old high-water marks.

## The 8 tools

All v2 tools are registered only by the v2 plugin; old tools (`team_agency_rotate`, recovery/forensics/alerting/block/team_session/…), old HTTP routes (`/team-agency/panel`, `/alerting`, `/team-agency/export`, …) and the old client panel no longer exist.

| Tool | Purpose |
| --- | --- |
| `team_agency_send` | In-team send by role. `team` + `role` / `roles[]` / `role:"*"` (coordinator-only broadcast) + `message`. Sender is the caller's current role in that team; topology `all`/`custom`; multi-target invalid/vacant/self/rate-limited/blocked targets are refused per target while legal targets proceed. Rate-limited per sender sliding window (default 30 targets/60s); only in-team send is limited. Muted roles are refused at routing (`member-blocked`, zero delivery/wake). A valid assignee send (to anyone) appends a task `activity` event. |
| `team_agency_phone` | Out-of-team direct message by `sessionId`. Authorization lives only in `auth-v2.json` (default deny; dialog choices allow-once / always-allow / pair-bidirectional / deny). No pairs/trustedSenders/blocks from the old policy. |
| `team_agency_roster` | Read-only. `action=get` (role, duty, current, vacant, history); `action=sessions` (coordinator only; root sessions with title/liveness/recent activity, paging). |
| `team_agency_team` | Coordinator-only writes: `create` (host form, see below), `delete` (host confirmation dialog `确认删除/取消`; confirmation-period changes reject with `team-changed`), `add-role` (optional `duty`), `remove-role`, `set-role` (binds an existing session; snapshots duty; in-flight tasks block replacement), `clear-role`, `set-role-duty`, `set-context-watch`, `block-member` / `unblock-member`. |
| `team_agency_summon` | `action=create`: create a normal host session (name, workspaceId, preset or provider+model) and optionally bind it to a vacant team role (coordinator only). Session-created-but-unbound keeps the session and reports `created-unbound`. |
| `team_agency_task` | Task ledger: `start` (coordinator; one open task per role; delivers brief and requires a receipt), `done` (bound assignee only), `abandon` (coordinator; only when the bound session/workspace is verified unavailable or a delivery never succeeded), `get`. New IDs per teamRoot from `t-1`. |
| `team_agency_handoff` | AGC handoff: `submit` (current role; six non-empty sections Changed / Verified / Not verified / Open questions / Repository / Next action; plugin-generated header facts; template upgrade; no-clobber; atomic log append), `deliver` (coordinator binds the latest version to a target session/role), `read` (bound target only; digest check + ack). |
| `team_agency_status` | Read-only status card / `view=compact` paging / `action=help`. Shows roles, liveness, open tasks + watchdog readings, active mutes, and context watermark readings. |

### Team creation form (host `userQuestions`, DSH 0.4.0-rc.1)

0.10.2 uses the host's neutral **userQuestions** dialog (not a web UI, not the target agent). DSH 0.4.0-rc.1 supports free-text questions: `AskUserQuestionItem.options` is optional, the web client renders a text input when a question has no options, and a free-text answer arrives as `{ id, selected: [], custom: "<text>" }`. The plugin therefore asks **three questions** in one dialog batch:

1. **Team name** (`[a-z0-9-]`, 1–64 chars; free text).
2. **teamRoot** (absolute path; free text).
3. **Context mode** (`compact` / `handoff-alert`; offered as two options, and a typed custom value is also accepted — single-select custom overrides selected).

`team_agency_team action=create` accepts `team`/`name`, `teamRoot`, `contextMode` as **prefill suggestions** shown in the question detail. The form answers are authoritative when present: a non-empty typed `custom` (or a valid single option for the mode) overrides the suggestion. **Skipping/leaving a question blank** (`selected: []` with `custom` missing/blank) adopts that question's coordinator suggestion; if a skipped question has no suggestion the request is rejected with `invalid-args` and **zero creation** (name/teamRoot are required; contextMode is NOT silently defaulted to compact). Every question's detail carries the line 「留空/跳过则使用建议值；没有建议值请填写」.

**teamRoot always carries a recommendation** (t-3 addendum). The `teamRoot` argument suggestion wins; when it is absent the plugin derives `<caller live root agent session.header.cwd>/team/<final team name>` (the typed team name if the user entered one, otherwise the `name` suggestion) and shows it in the teamRoot question detail (「推荐值（自动推导）：<cwd>/team/<你填写的团队名>；留空将使用 …」). When there is neither a `teamRoot` suggestion nor a usable absolute caller cwd, `create` returns `invalid-args` **before opening the form** (the dialog is never shown, ask 0, zero creation); the coordinator must supply a `teamRoot` suggestion.

`contextWatch`/`topology` still travel as optional arguments (compact + contextWatch is rejected with `invalid-context-watch`). The creator becomes the coordinator. On success the team registry is written atomically to `teams-v2.json`.

- No `userQuestions` service, a cancelled/closed dialog, timeout (independent timer, default 180000 ms / configurable), caller abort, or a late answer after timeout/abort → `confirmation-denied` and **zero creation**. Answers after timeout/abort are ignored even if the answerer ignores abort.
- Strict answer parsing: exactly one item per known question id, no unknown/duplicate/mixed ids, `selected` must be `string[]`, `custom` optional string; name/root must have empty `selected` and resolve to non-empty text (typed answer, else suggestion); for the mode, `selected` must be empty or exactly one valid option (`compact` / `handoff-alert`) — multi-select, duplicate or unknown labels are rejected with `invalid-args` even when `custom` is present; a legal single option may still be overridden by a legal typed `custom`; otherwise mode resolves from typed custom > single selected option > suggestion and must be `compact` or `handoff-alert`; otherwise `confirmation-denied` / `invalid-args`, zero creation. Name/teamRoot are then validated by the core (`invalid-team-name`, `invalid-team-root`, uniqueness etc.). Missing a question item is NOT a skip (skip = an item with `selected: []`); the error says the answer must contain that question.
- Initial roles are not asked; add them afterwards with `add-role` / `set-role`. There is no separate confirm step after the form: the submitted form itself is the human confirmation.

### Host dialogs and caller-agent binding (phone / team create / team delete)

DSH 0.4.0-rc.1 `userQuestions.ask()` has two paths: with **no `request.agent`** it runs the root, globally-scoped `user-questions/request` waterfall; with **`request.agent`** it runs `validateAsk` → `assertLiveRoot` (`ctx.get("agents").get(agent.id) === agent`, `agent.session.header.origin !== "subagent"`) and then an **agent-scoped** waterfall (`scopeTarget(agent, agent)`). The Web UI answerer only listens on the agent-scoped path, so a neutral (agent-less) ask has no answerer on the real host (`NO_PROVIDER` → `no user-questions answerer accepted the request`).

The v2 plugin therefore resolves the exact live root Agent of the calling session from the host registry (`runtime.agents.get(callerSessionId)` — the same object identity `assertLiveRoot` requires, not a look-alike `exec.agent` wrapper) and passes it as `request.agent` on all three dialogs:

- `team_agency_phone` authorization: bound to the **sender/caller** agent (never the target — the target may be cold). Authorization still happens **before** any target `ensureLive`/resume; allow/always/pair then wake and deliver, while deny/timeout/late/abort/unknown still deny without waking or delivering.
- `team_agency_team create`: the three-question creation form is bound to the caller agent.
- `team_agency_team delete`: the `确认删除/取消` confirmation is bound to the caller agent.

If the registry cannot provide a live root agent for the caller (missing/non-live/subagent), the plugin keeps the original neutral ask fallback (no `agent` in the request). On the real host that path has no global answerer, so the dialog fails closed: phone → `auth-denied`, create/delete → `confirmation-denied` with zero creation/deletion/wake; it never crashes and never executes without an answer. No DSH host files or patches are modified for this binding.

Single-question dialogs are strict: the answer batch must contain **exactly one item** (`answers.length === 1`) carrying the matching question id (`phone-auth` or `team-agency-v2-team-delete`). Duplicate or conflicting answers for the same id, unknown ids, mixed extra items, missing `answers`, or malformed `selected` are all rejected with zero action: phone → `auth-denied` (no grant write, no wake, no delivery); delete → `confirmation-denied` (no deletion). The creation form already enforces exactly one answer per known question and rejects unknown/duplicate/mixed extras. The phone authorization dialog is shown on the **sender/caller** agent-scoped surface, so its question, options, tool description and help name the **sender session** and the **target session** explicitly (never "本会话"/receiver-side framing); the cold target is resumed only after authorization succeeds.

## Team model

`Team { id, name, teamRoot, createdAt, topology, contextMode, contextWatch?, instructions, roles: [{ role, current, history, duty }] }`.

- `id` opaque (`[A-Za-z0-9_-]{1,64}`, uuid by default); `name` `[a-z0-9-]{1,64}`; `teamRoot` normalized absolute path, unique (junction/symlink aliases resolved through the nearest existing ancestor).
- **Topology**: `{mode:"all"}` (全通) is the default and the only mode exposed by the creation form. `{mode:"custom", edges:[{from,to}]}` is a **reserved capability** that `canCommunicate`/send already understand (and `create` may receive as an argument), but this release has **no topology editing entry** and **no read-only topology view yet** (deferred; future editing will require user confirmation). Edges do not change when roles are replaced.
- **Context mode**: `compact` (default; no watermark watching) or `handoff-alert` (context watcher active). Switching/editing an existing team's context mode is not offered in 0.10.2; the context mode is fixed at creation (migrated teams are compact).
- **contextWatch** (handoff-alert only): `{thresholdPercent: 70 default, integer 1–99, roles?: roleName[]; omitted = "all" = every incumbent non-coordinator role}`. Coordinator is never in scope. `set-context-watch` (coordinator only) patches threshold/roles.
- Old `teams-v2.json` records: missing `duty` normalizes to `""`; a handoff-alert team missing `contextWatch` normalizes to `{thresholdPercent:70, roles:"all"}`; compact teams must not carry `contextWatch`.
- One ordinary session may hold only one ordinary role across teams; a coordinator may coordinate several teams but cannot also hold an ordinary role. In-flight open tasks block replacing/clearing/removing that role and deleting the team.

## Role duty (2c)

`Role.duty` is guidance text only (never permissions/topology/authorization). `add-role` accepts an optional `duty`; `set-role-duty` (coordinator only) edits it. When `set-role` (or `summon` binding a vacant role) binds a session, the plugin snapshots that role's current duty into `duty-snapshots-v2.json`; the `team-agency:role-duty` system-prompt section (order = `TEAM_POLICY` + 1, `interpolate:false`, registered through the public `ctx.systemPrompt.section()` extension point) reads only that session's snapshot. Editing duty, clearing/removing a role never rewrites already-bound sessions' prompts; the next binding re-snapshots. Re-binding the same session refreshes the snapshot. Injection/snapshot failure → `duty-inject-failed`, roster unchanged (partial snapshot rolled back). Coordinator duty is archived/displayed only (coordinator cannot be re-bound). If the host does not provide `systemPrompt`, duty is stored but not injected. Patch boundary (t-183): the installed `system-prompt-rebuild-in-place` patch rebuilds the current system-prompt node in place when a section changes; this release adds/modifies no DSH installation or patch files.

## Task watchdog + send rate limit + temporary mute (3a)

- `tasks-v2.jsonl` is append-only and strictly parsed (`activity` events reference an open task, matching teamId and the bound assignee session; any violation → `tasks-v2-corrupt` fail-closed). Every append is atomic (old log + event → temp file → single full write check (`short-write`) → fsync → close → rename): a short/partial write or EIO leaves the original log byte-identical. All timestamps are strict ISO-8601 with timezone.
- **Activity**: only the assignee's own valid in-team `send` (to anyone) refreshes `lastActiveAt` via a persisted `activity` event; coordinator probe, other members, session liveness/idle/tool activity do not. Muted-send rejections do not count. Activity write failure is advisory for send (send may still deliver).
- **Watchdog** (`lib/v2/watchdog.js`): aligned N-minute cycles (default 10, `watchdogMinutes`), at most one reminder per cycle to the team coordinator through the public delivery layer (taskId, role, bound session, startedAt, lastActiveAt, elapsed, since-active, reminder count, session readings: live/status/recent activity/contextPressure when available). Delivery failure records `lastError`, does not mark the cycle, retries next poll; never crashes or auto-dones/abandons. Restart rescans open tasks; overdue tasks wait a startup grace (default 5s) then send one catch-up reminder and resume aligned boundaries. Reminder counts/lastReminderAt are runtime-local; `lastActiveAt` is durable. Reminders are re-validated after every await: dispose generation guards, final enqueue re-reads open tasks and abandons stale reminders when the task closed or the assignee refreshed activity. `status` derives fresh readings from the ledger. Transient per-team `listOpen` errors preserve dedup state.
- **Rate limit** (`lib/v2/rate-limit.js`): per-sender in-memory sliding window, default **10 points/60s** (`sendRateLimit:{limit,windowMs}`). A single-target send costs 1 point; `roles[]` costs 1 point per legal target; over-limit targets are `refused(reason="rate-limited")` before verify/ensureLive — no wake, no delivery; remaining legal targets continue. **Broadcast `role:"*"` costs a fixed 3 points per call** regardless of target count: before target resolution it atomically checks/charges 3 points — fewer than 3 remaining rejects the WHOLE broadcast with a top-level `error.code="rate-limited"` (empty results, zero delivery, zero wake, no points consumed, never a partial send); with >= 3 points it consumes 3 once and then delivers by topology/incumbency without per-target charges (an authorized broadcast call pays the fixed cost even if topology/incumbency leaves zero deliverable targets). Restart clears counters; phone/task/handoff are not rate-limited.
- **Temporary mute** (`lib/v2/block-store.js`, `team_agency_team block-member`/`unblock-member`): coordinator-only, role must exist and not be coordinator; duration default 30 min, `(0,1440]`, tiny positive durations normalize to at least 1 ms; reason optional non-empty. Persisted in `<teamRoot>/blocks-v2.json` per teamId, expires by time, repeated block updates until, unblock is idempotent; corrupt file fails closed (`blocks-v2-corrupt`). Routing rejects the muted role's incumbent in-team sends (single/multi/broadcast) with `error.code="member-blocked"`, empty results, zero delivery/wake; send re-checks mute both before and after target `ensureLive` (a mute that lands while a target is resuming still blocks delivery). Other members may still send to the muted role; task.done/handoff.submit/roster writes are unaffected. Block results state the role, until timestamp, reason and ask the coordinator to report the state to the user.

## Context watermark watch (3b)

- Applies only to `handoff-alert` teams; `compact` teams are never watched. Only **active** sessions (`agents.get(sessionId)` present) are read. Preferred source is `sessionProjections.getProjections(agent.session, ["contextPressure","modelSelection"])` (live wire view); fallback is `sessionQuery.observeSession(id,{projectionMode:"all"})` for the same live session. **Cold sessions are skipped** — observeSession also returns historical snapshots for them, which are never treated as live pressure. A failed turn exposing only `{surfaceTokens}` is **no reading**, never 0% pressure.
- Threshold math: `W = contextPressure.contextWindow`, `A = ceil(W × p / 100)`, `T = floor(min(W × r, W − H))`; `r=0.9`, `H=32768` by default, from the `dsh-compaction-basic` resolved config and its per-model `modelPolicies` when readable (runtime option `getCompactionConfig` can inject the effective config; the real standard-preset isolate may be unreachable from the plugin root, in which case defaults are used — this is not a claim that presets were read). Valid iff integer `1 ≤ p ≤ 99`, `W>0`, `A>0`, `T>0` and `100×A + 5×W < 100×T` (strictly a 5-percentage-point margin below the compaction point). `set-context-watch` validates a new threshold against every currently active, visible in-scope window; any violation → `invalid-threshold` with **zero write**. With no visible window it may be stored; at runtime an invalid window/policy never alerts and is shown as `invalid-threshold` in status.
- Alerting (`lib/v2/context-watch.js`): when `pressureTokens ≥ A`, the coordinator receives one reminder via the public delivery layer (role, session, tokens/W, percent, threshold p/A, compaction point T/r/H, tier, alert count, suggestion to prepare handoff and use `set-role` after user confirmation; **no automatic replacement**). Dedup is per `(teamId, role)` with session + config signature. Tier 1 is the crossing of A; each additional `ceil(5%·W)` above A is a higher tier. Same tier alerts once. A readable pressure below A resets the crossing (re-crossing alerts again); receding to a lower tier then rising again, rising to a higher tier, role incumbent change, or contextWatch config change re-alerts. No reading / invalid window / cold session / temporarily vacant in-scope role **never resets** the tier or count. Delivery failure records `lastError`, does not mark the tier, retries next poll. After every await the watcher checks its generation; final enqueue re-validates team/mode/config signature/incumbent/coordinator, re-reads live pressure and records the **actually delivered tier** (`outcome.tier`); a stale pressure-drop adopts the final pressure/tier back into state and readings so a later genuine crossing alerts again. dispose clears timers/state and never enqueues or resurrects readings.
- Timer: runtime-internal poll (`contextWatchPollIntervalMs`, default 30000 ms), started/disposed in `ctx.effect` (label `team-agency-v2: context-watch`), independent of the task watchdog, timer unref'd. Inject `now`/`setTimer`/`clearTimer`/`compaction` in tests.

## Status and help

`team_agency_status` shows the caller's teams (or a named `team`): roles/current/vacant and live/cold, open tasks with `lastActiveAt`/reminder count/next reminder/last error, active mutes with expiry, and for handoff-alert teams every in-scope active session's `tokens/W/percent/threshold/A/T/above/tier/alertCount/lastAlertAt/lastError`. Invalid windows and no-reading sessions are listed separately and never misreported. Compact teams are marked `compact` (not monitored); cold sessions are listed as skipped, never as live readings. `view=compact` returns paginated lines (`team/mode:`, `team/role:`, `team/task:`, `team/block:`, `team/water:`, `team/water-cold:`). `action=help` returns the v2 help text.

## Removed 0.10.1 surface (0.10.2 final cleanup)

Removed from this repository: all legacy host modules (`lib/client.js`, `lib/watchdog*.js`, `lib/recovery.js`, `lib/recover-shell.js`, `lib/policy-store*.js`, `lib/lifecycle*.js`, `lib/forensics.js`, `lib/messaging.js`, `lib/registration.js`, `lib/rotation.js`, `lib/handover.js`, `lib/read-surface.js`, `lib/team-tools.js`, `lib/team-ledger-tools.js`, `lib/team-session-*.js`, `lib/resident-*.js`, `lib/sections*.js`, `lib/legacy-import.js`, `lib/policy-migration.js`, `lib/host-adapter.js`, `lib/ledger*.js`, `lib/addressing.js`, `lib/block.js`, `lib/status-compact.js`, `lib/summon-tools.js`, `lib/task-flow.js`, `lib/member-sync.js`, `lib/revive-consents.js`, `lib/roster-write.js`, …), the old CLI scripts (`scripts/…`), the deep-link helper files (`dsh-open.cmd`, `register-protocol.ps1`), the old client/adaptation/release/lifecycle tests, and the old client export/client bundle config. Only `lib/index.js`, `lib/shared.js`, `lib/state-io.js` and `lib/v2/` (21 files) remain under `lib/`. The old 0.10.1 tools/routes/watchdogs/forensics/lifecycle timers/client panel are never registered or loaded. Historical design documents remain under [`docs/`](docs) for traceability (including the append-only [`docs/verification-log.md`](docs/verification-log.md) and the updated [`docs/2026-10-15-store-compliance.md`](docs/2026-10-15-store-compliance.md)).

## Tests

Run with an isolated `DSH_HOME` (fresh temp directory per run) so host-bound state is never touched:

```powershell
$env:DSH_HOME = "D:\HarnessWorkspace\Team_Lanyi\t-186\tmp\test-home"
$env:DSH_TA_V2_TEST_ROOT = "D:\HarnessWorkspace\Team_Lanyi\t-186\tmp\v2-run"
npm run test:all
```

`npm test`, `npm run test:all` and `npm run test:v2` all run the same six pure-Node suites (no test framework, no devDependencies):

| Suite | Checks | Focus |
| --- | --- | --- |
| `test/v2-team-core.test.mjs` | **31** | team model/validation/locks/conflicts/legacy normalization (unit) |
| `test/v2-tools.test.mjs` | **85** | delivery, send/phone/roster/team/summon/status, duty, rate limit (default 10 points/60s; single/roles[] 1 point per target; broadcast fixed 3 points all-or-nothing), mute, task watchdog races, context watch (thresholds/config/alert cycle/cold skip/delivery retry/tier drift/no-reading/dip/timers/dispose/apply), userQuestions caller-agent binding (phone/team create/team delete), neutral-ask fallback, strict single-answer dialog parsing (duplicate/conflicting/unknown/mixed denied) and phone sender→target wording |
| `test/v2-task-handoff.test.mjs` | **55** | task + handoff AGC contracts, activity/watchdog/gaps/atomic logs/short-write safety |
| `test/v2-migration.test.mjs` | **13** | first-start migration from legacy policy.json: two teams, pending/provisional dropped, workspace→teamRoot mapping, shared-workspace teams mapped before root dedupe, strict current/history/coordinator consistency fail-closed with zero write, concurrent no-replace publish (first publisher's bytes/team ids preserved), read-only legacy bytes, idempotence/no overwrite, empty/missing/corrupt cases, post-migration roster/tasks/handoff t-1/h-1 |
| `test/v2-create-form.test.mjs` | **5** | creation form via host userQuestions: three questions/free-text shapes/suggestions/answer authority, cancel/timeout/abort zero creation, strict answer parsing (incl. mode multi/unknown selected rejected even with custom; legal single+custom override accepted; missing item is not a skip), skip/blank adopts the per-question suggestion (no suggestion -> invalid-args), teamRoot always recommended (args suggestion > caller-cwd `/team/<name>` derivation; no cwd+suggestion -> invalid-args before the form, ask 0) |
| `test/v2-entry.test.mjs` | **3** | default v2 apply without env (8 tools, watchers start/dispose, no legacy routes/files), static cleanup/package/cordis checks |

Individual suites: `npm run test:migration`, `npm run test:form`, `npm run test:entry`; the original three remain `node test/v2-team-core.test.mjs`, `node test/v2-tools.test.mjs`, `node test/v2-task-handoff.test.mjs`.

## Known boundaries

- The effective `dsh-compaction-basic` config may be unavailable from the plugin root scope (the standard preset mounts it in an isolated group); context watch then uses `r=0.9`, `H=32768`, and `modelPolicies` only when a config is readable/injected.
- Context-watch counts/tiers and task-watchdog reminder counts are runtime-local (reset on restart; durable state is `lastActiveAt` / task ledger). No auto replacement, no auto poke, no auto done/abandon.
- Topology: default `all`; `custom` has no editing entry and no read-only view yet (future editing will require user confirmation). Context mode is fixed at team creation.
- Handoff `deliver`/`read` follow the 2c/AGC contract; ack is a soft gate (proves the bound version was read, not a hard permission gate). Old 0.10.1 handoff/tasks/roster/decisions files are untouched.
- Phone authorization is default-deny and independent of topology; for in-team communication use role-addressed `send`. Old pairs/trustedSenders/rememberTargets/blocks are not migrated (old authorization is revoked in 0.10.2; `auth-v2.json` starts empty).
- `lib/shared.js` keeps a small self-contained set of shared helpers used by v2 (`localStamp`, `preview`, `wellFormed`, `askDialog`); it has no imports from removed modules.

## License & Credits

- **Fork additions/modifications**: **MITNC-1.0** (MIT + No Claude, target Anthropic) — see [`LICENSE-MITNC`](LICENSE-MITNC), `Copyright (c) 2026 KX99Ex`.
- **Upstream `dsh-team-link` parts**: **MIT** — see [`LICENSE`](LICENSE), upstream copyright notices retained.
- **Credits**: this repository `dsh-team-agency` forks [`shenhuanageshei/dsh-team-link`](https://github.com/shenhuanageshei/dsh-team-link) v0.9.0; `dsh-team-link` inherited from [`PwnKY/dsh-session-link`](https://github.com/PwnKY/dsh-session-link).

Historical design documents are under [docs/](docs/).
