# dsh-team-agency 0.11.0

A team of agents — multi-session team collaboration for **DeepSeek Harness (dsh)**, maintained fork of `dsh-team-link`.

**0.11.0** is the first **v2-only** release: exactly **8 tools**, **no environment flag**, and **no web client/panel**. Loading the plugin always enters the v2 runtime (`lib/index.js` → `applyV2`); the old 0.10.1 tool surface, HTTP routes, watchdogs, forensics, lifecycle timers and client bundle are no longer part of this package.

> Version note: `0.10.2` was a development-only version that was never published; all of its changes (including the t-187 dialog series and t-5 rate-limit adjustment) are included in 0.11.0.

## Requirements

| Requirement | Version / note |
| --- | --- |
| Node.js | `>=22` (`engines.node`) |
| DeepSeek Harness (dsh) | `>=0.4.0-rc.1` (`engines.dsh`); tested against 0.4.0-rc.1 |
| Runtime dependencies | **None.** Only host-provided peers `@deepseek-ai/dsh-tools` and `@deepseek-ai/cordis` |

## Install / activation

```powershell
dsh plugin --profile web add dsh-team-agency   # or a local link/path to this checkout
# restart the profile; no TEAM_AGENCY_V2 variable is read
```

`package.json` ships `lib/`, `cordis.patch.yml`, licenses, `README.md`, `CHANGELOG.md` and `docs/`. The bundle patch only inserts this package's own row (`id: team-agency`, `name: 'dsh-team-agency'`).

On load, `applyV2` registers the 8 tools, starts the **task watchdog** and **context watch** inside `ctx.effect`, and registers the optional role-duty prompt section through `ctx.inject(["systemPrompt"], ...)`; unloading disposes timers and sections. No DSH host files or patches are modified by this package.

## Quick start: create a team

`team_agency_team action=create` opens the host's `userQuestions` dialog with **three questions** in one batch:

1. **Team name** (`[a-z0-9-]`, 1–64 characters; free text).
2. **teamRoot** (absolute path; free text).
3. **Context mode** (`compact` or `handoff-alert`; offered as two options, and a typed custom value is also accepted).

Form rules:

- `team`/`name`, `teamRoot` and `contextMode` passed to the tool are **suggestions** shown in each question's detail.
- A non-empty typed answer (or a valid single option for the mode) **overrides** the suggestion.
- **Skipping or leaving a question blank** (`selected: []` with `custom` missing/blank) **adopts that question's suggestion**. If a skipped question has no suggestion, the request is rejected with `invalid-args` and **zero creation** (`name`/`teamRoot` are required; `contextMode` is **not** silently defaulted to `compact`).
- **teamRoot always carries a recommendation**: the `teamRoot` argument suggestion wins; when absent, the plugin derives `<caller live root agent session.header.cwd>/team/<final team name>` (the typed team name if entered, otherwise the `name` suggestion) and shows it in the question detail. If there is neither a `teamRoot` suggestion nor a usable absolute caller cwd, `create` returns `invalid-args` **before opening the form** (ask 0, zero creation).
- Every question's detail includes the line `留空/跳过则使用建议值；没有建议值请填写。`
- **Mode answer shape (strict)**: the mode `selected` must be either `[]` or exactly one valid option (`compact` / `handoff-alert`). Multi-select (including duplicates), unknown labels, or a valid+unknown mixture are rejected with `invalid-args` and zero creation **even when `custom` is present**. A legal single option may be overridden by a legal typed `custom` (both directions: `compact` selected + custom `handoff-alert` resolves to `handoff-alert`, and `handoff-alert` selected + custom `compact` resolves to `compact`). An empty `selected` with a legal `custom` (or a suggestion when the answer is blank) follows the existing custom/suggestion paths.
- The submitted form is the human confirmation: there is no separate confirm step after it. The creator automatically becomes the team's **coordinator**.
- `contextWatch`/`topology` still travel as optional `create` arguments (`topology` may be `{mode:"all"}` or `{mode:"custom",edges:[...]}` and is applied to routing; the creation form does not ask for topology; `compact` + `contextWatch` → `invalid-context-watch`). Initial roles are not asked; add them afterwards.

Typical follow-up:

```text
team_agency_team  action=add-role  team=<name>  role=worker  duty="Implement assigned tasks"
team_agency_team  action=set-role  team=<name>  role=worker  sessionId=<existing session id>
team_agency_send  team=<name>  roles=["worker"]  message="Please pick up task t-1"
```

`team_agency_summon action=create` can create a normal host session and, as coordinator, optionally bind it directly to a vacant team role. If the session is created but binding fails, the session is kept and the result reports `created-unbound`.

## Team model

`Team { id, name, teamRoot, createdAt, topology, contextMode, contextWatch?, instructions, roles: [{ role, current, history, duty }] }`.

- `id` is opaque (`[A-Za-z0-9_-]{1,64}`, uuid by default); `name` matches `[a-z0-9-]{1,64}`; `teamRoot` is a normalized absolute path and must be unique (aliases resolved through the nearest existing ancestor).
- A **role** is an addressable seat in a team. `current` is the incumbent session id or `null` (vacant); `history` records incumbent changes; `duty` is guidance text (see [Role duty](#role-duty)).
- The **coordinator** is the role named `coordinator`. A session may hold only one ordinary role across teams; a coordinator may coordinate several teams but cannot also hold an ordinary role. In-flight open tasks block replacing, clearing or removing a role and deleting the team.
- **Topology**: `{ mode: "all" }` (everyone can reach everyone) is the default. `{ mode: "custom", edges: [{from,to}] }` is also functional: `team_agency_team action=create` accepts a `topology` argument (including `custom`) and passes it through to the core; `send`/`canCommunicate` enforce the custom edges per target; `team_agency_roster action=get` displays the team's topology (`all` or the custom edges). The creation form does not ask for topology, and this release has **no topology editing entry and no dedicated UI** (future editing will require user confirmation).
- **Context mode** is chosen at creation: `compact` (no watermark watching) or `handoff-alert` (context watch active). There is no entry yet to switch an existing team's mode.
- **contextWatch** (`handoff-alert` only): `{ thresholdPercent: 70 default (integer 1–99), roles?: roleName[] }`; omitted `roles` means `"all"` = every incumbent non-coordinator role. The coordinator is never in scope. `team_agency_team action=set-context-watch` (coordinator only) patches threshold/roles.

## The 8 tools

| Tool | Purpose and key parameters |
| --- | --- |
| `team_agency_send` | In-team send by role: `team` + exactly one of `role` (a role name or `"*"`) / `roles[]` + `message`. `role:"*"` is a **coordinator-only broadcast** over other incumbent roles. Role addressing only (no session ids/resident/task/meta). Topology is enforced per target; invalid/vacant/self/out-of-range/rate-limited targets are refused per target while legal targets proceed. A sender holding a temporarily muted role is rejected at routing (`member-blocked`, zero delivery/wake) for single/multi/broadcast sends; mute only blocks the muted role's own in-team sends — other members may still send **to** the muted role. See [Sending and rate limiting](#sending-and-rate-limiting) and [Temporary mute](#temporary-mute). |
| `team_agency_phone` | Out-of-team direct message: single `sessionId` + `message`. Authorization lives only in `auth-v2.json`; default deny. Four choices: allow once / always allow / pair (bidirectional) / deny. See [Phone authorization](#phone-authorization-out-of-team). |
| `team_agency_roster` | Read-only. `action=get` returns the team (`name`/`teamRoot`/`contextMode`/`topology` — `all` or the custom edges — plus `contextWatch` where applicable), roles, duty, incumbent, vacant and history. `action=sessions` (coordinator only) lists root sessions with title snapshot, liveness, recent activity and paging. |
| `team_agency_team` | Coordinator-only writes: `create` (host form), `delete` (host confirmation `确认删除`/`取消`; changes during confirmation reject with `team-changed`; only the registry entry is deleted — old teamRoot files are not), `add-role` (optional `duty`), `remove-role`, `set-role` (binds an existing session; snapshots duty; in-flight tasks block replacement), `clear-role`, `set-role-duty`, `set-context-watch`, `block-member` / `unblock-member`. |
| `team_agency_summon` | `action=create`: creates a normal host session (name, `workspaceId`, preset or provider+model) and optionally binds it to a vacant team role (coordinator only). Session-created-but-unbound keeps the session and reports `created-unbound`. |
| `team_agency_task` | Durable task ledger: `start` (coordinator; one open task per role; delivers the brief and requires a receipt), `done` (bound assignee only), `abandon` (coordinator; only when the bound session/workspace is verified unavailable or no delivery ever succeeded), `get`. IDs run per teamRoot from `t-1`. |
| `team_agency_handoff` | AGC handoff: `submit` (current role; six non-empty evidence sections + optional Notes; plugin-generated header facts; no-clobber; atomic log append), `deliver` (coordinator binds a handoff version to a target session or role), `read` (bound target only; digest check + ack). |
| `team_agency_status` | Read-only status card, `view=compact` paging, or `action=help`. Shows the caller's teams (or a named team): roles/liveness, open tasks with watchdog readings, active mutes and context-watermark readings. |

## Sending and rate limiting

`team_agency_send` is the only in-team communication tool:

- **Addressing**: `role` (single role name), `roles[]` (multi-select role names), or `role:"*"` (broadcast). `role` and `roles` are mutually exclusive. `roles[]` never accepts `"*"`.
- **Sender authority**: the sender is the caller's current role in the target team (derived from the roster, never from model-supplied text). You cannot send to yourself.
- **Per-target filtering**: for `roles[]`, unknown/vacant/self/out-of-topology targets are returned as `refused(reason)` and never woken; legal targets continue. Broadcast is coordinator-only and covers other incumbent roles according to topology.
- **Rate limit** (`lib/v2/rate-limit.js`): per-sender in-memory sliding window, default **10 points per 60 seconds** (`sendRateLimit: { limit, windowMs }` runtime option; the clock is injectable for tests). Restart clears counters.
  - A single-target send costs **1 point**.
  - `roles[]` costs **1 point per legal target**. A target with insufficient quota is `refused(reason="rate-limited")` at the routing layer, before verify/`ensureLive` — no wake, no delivery; remaining legal targets continue. Rejected targets are not charged.
  - A broadcast `role:"*"` is **one call costing a fixed 3 points**, regardless of the number of target roles. Before target resolution it atomically checks/charges 3 points:
    - fewer than 3 points remaining → the **whole broadcast is rejected** with a top-level `error.code="rate-limited"` and empty `results` (zero delivery, zero wake, no points consumed, never a partial send);
    - at least 3 points → 3 points are consumed once and delivery then follows topology/incumbency with **no per-target charges**. An authorized broadcast call pays the fixed 3 points even if topology/incumbency leaves zero deliverable targets.
  - `phone`, `task` and `handoff` are **not** limited by this limiter.
- **Activity**: only the assignee's own valid in-team send (to anyone) refreshes `lastActiveAt` of that assignee's open tasks via a durable `activity` event. Coordinator probes, other members, liveness/idle/tool activity do not count. **A send rejected by the rate limiter still refreshes `lastActiveAt`** (single/`roles[]` refusal or a whole-broadcast rejection) — activity tracks liveness of a valid send; only muted-send rejections do not count. Activity-write failure is advisory for send.

### Phone authorization (out-of-team)

`team_agency_phone` takes a **single** `sessionId` + `message` (no arrays, broadcast, task or meta fields).

- Authorization is stored only in `$DSH_HOME/team-agency/auth-v2.json` (starts empty; old `policy.json` pairs/trustedSenders/rememberTargets/blocks are **not** migrated or honored).
- If the sender already has a matching grant (pair or "always allow"), the message is delivered directly. Otherwise the host `userQuestions` dialog is shown with four options: **允许（本次） / 始终允许（记住发送方） / 配对（双向免确认） / 拒绝（不授予）**.
- The dialog is shown in the **sender/caller session** (bound to the caller's live root agent, agent-scoped) — **not** in the target/receiver session. Question, detail and option text explicitly name the sender session and the target session.
- **Default deny**: no `userQuestions` service, cancel/close, timeout (independent timer, default 180 s / configurable), caller abort, late answer, deny or an unrecognized answer all yield `auth-denied`; no grant is written, no wake, no delivery.
- **Cold targets are resumed only after authorization succeeds**: authorization is checked before any target `ensureLive`/resume; allow / always-allow / pair then wake and deliver.
- Single-question answers are strict: the batch must contain **exactly one item** (`answers.length === 1`) carrying the expected id (`phone-auth` or `team-agency-v2-team-delete`); duplicate/conflicting answers, unknown ids, mixed extra items, missing `answers` or malformed `selected` are rejected with zero action.
- Old in-team `send` is unaffected: phone authorization is a separate out-of-team path.

## Tasks and the watchdog

- `tasks-v2.jsonl` is append-only and strictly parsed (`activity` events must reference an open task with matching teamId and bound assignee session; any violation → `tasks-v2-corrupt`, fail-closed). Every append is atomic: old log + event → temp file → full-byte write check (`short-write`) → fsync → close → rename. A short/partial write leaves the original log byte-identical. Timestamps are strict ISO-8601 with timezone.
- `task start` (coordinator) requires an assignee role that is not `coordinator`, allows at most one open task per role, records the task, and delivers the brief; the assignee returns a receipt such as `收到 t-N`. `done` is accepted only from the bound assignee session. `abandon` is coordinator-only and only when the host verifies the bound session/workspace is unavailable or no delivery ever succeeded.
- **Watchdog** (`lib/v2/watchdog.js`): aligned N-minute cycles (default **10**; `watchdogMinutes`), at most one reminder per cycle to the team coordinator through the public delivery layer. Reminders include taskId, role, bound session, startedAt, lastActiveAt, elapsed/since-active, reminder count, and session readings where available (live/status/recent activity/context pressure). The watchdog **never auto-dones or auto-abandons**.
- Delivery failure records `lastError`, does not mark the cycle, and retries on the next poll. On restart, open tasks are rescanned; overdue tasks wait a startup grace (default 5 s), then send one catch-up reminder and resume aligned boundaries.
- Reminder counts/lastReminderAt are runtime-local; `lastActiveAt` is durable. Reminders are re-validated after every await (dispose generation guards; final enqueue re-reads open tasks and abandons stale reminders when the task closed or the assignee refreshed activity). Transient per-team `listOpen` errors preserve dedup state. `status` derives fresh readings from the ledger.

## Handoff (AGC)

`team_agency_handoff` implements the AGC (agent-generated content) handoff contract. New handoff ids are team-scoped and start at `h-1` per teamRoot; the first submit for a `(teamId, role)` allocates the next id.

- **submit** (caller must currently hold a role in the team): requires the **six evidence sections** to be present and non-empty: `Changed` / `Verified` / `Not verified` / `Open questions` / `Repository` / `Next action`, plus optional `Notes`. Boundary facts (team, role, previous/current holder, time, version, open tasks) are filled in by the plugin from the roster/task store; authors do not hand-write the header. The first submit for a `(teamId, role)` allocates a new handoff id at version 1; **later submits for the same `(teamId, role)` reuse that handoff id and increment the version** (a different role gets a new id). Submit is no-clobber and appends to `<teamRoot>/handoff/handoff-v2.jsonl` atomically (with short-write checks); previous content files are retained.
- **deliver** (coordinator only): binds the latest version of a handoff to a target session or role; the target must be the current (incumbent) member/role. A received handoff must be checked against Repository and task records.
- **read** (only the target bound by deliver): returns the bound version with metadata, verifies the content sha256, and records an ack (version + time). Ack is a **soft gate** — it proves the bound version was read, not a hard permission gate for other tools. Rechecking the target's incumbency happens on read.
- **Template** (`<teamRoot>/reference/handoff-template.md`): created when absent (`status:"created"`), left alone when current (`"current"`), upgraded in place only when it is the byte-exact built-in 2b five-section template (`"upgraded"`, line endings normalized only), and **never overwritten** when user-modified/custom (`"custom-kept"`; submit surfaces this explicitly).
- Old 0.10.1 handoff files (`handoff-*.md`) are never read, modified or deleted.

## Role duty

`Role.duty` is guidance text only — it never participates in permissions, topology or authorization decisions.

- `add-role` accepts an optional `duty`; `team_agency_team action=set-role-duty` (coordinator only) edits it.
- When `set-role` (or `summon` binding a vacant role) binds a session, the plugin snapshots that role's current duty into `duty-snapshots-v2.json`. The `team-agency:role-duty` system-prompt section (order `TEAM_POLICY + 1`, `interpolate:false`, registered through the public `ctx.systemPrompt.section()` extension point) reads only the bound session's snapshot.
- Editing duty, clearing/removing a role, or rebinding does **not** rewrite already-bound sessions' prompts; the next binding re-snapshots. Re-binding the same session refreshes the snapshot.
- Injection/snapshot failure → `duty-inject-failed`, roster unchanged (partial snapshot rolled back). Coordinator duty is archived/displayed only (the coordinator cannot be re-bound). If the host lacks `systemPrompt`, duty is stored but not injected.
- **Host capability boundary**: per-session section text via `ctx.systemPrompt.section` is a stock rc.1 capability. Complete withdrawal/in-place update of the duty block (removing the old system block from wire history on section change) relies on the host-side `system-prompt-rebuild-in-place` patch. That patch belongs to the host, is **not part of this package**, and this release adds/modifies no DSH installation or patch files.

## Context modes and context watch

- `compact`: no context-watermark watching. `handoff-alert`: the context watcher is active. Mode is chosen at team creation; the form does **not** default to `compact` (a skipped mode question requires a suggestion or explicit choice; otherwise `invalid-args`).
- `contextWatch` (handoff-alert only): `thresholdPercent` default **70** (integer 1–99); `roles` omitted or `"all"` = every incumbent non-coordinator role. The coordinator is never in scope. `team_agency_team action=set-context-watch` (coordinator only) patches threshold/roles; legacy handoff-alert records missing contextWatch normalize to `{thresholdPercent:70, roles:"all"}`; compact teams must not carry it.
- **Readings** only from **active** sessions (`agents.get(sessionId)` present). Preferred source: `sessionProjections.getProjections(agent.session, ["contextPressure","modelSelection"])`; fallback: `sessionQuery.observeSession(id, {projectionMode:"all"})` for the same live session. **Cold sessions are skipped** — historical snapshots are never treated as live pressure. A failed turn exposing only `{surfaceTokens}` is **no reading**, never 0%.
- **Threshold math**: `W = contextPressure.contextWindow`; `A = ceil(W × p / 100)`; `T = floor(min(W × r, W − H))`. Defaults `r = 0.9`, `H = 32768`, taken from the `dsh-compaction-basic` resolved config and its `modelPolicies` when readable (runtime option `getCompactionConfig` can inject the effective config); otherwise the defaults are used. Validity requires `1 ≤ p ≤ 99`, `W > 0`, `A > 0`, `T > 0` and `100×A + 5×W < 100×T` (strictly a **5-percentage-point margin** below the compaction point). `set-context-watch` validates a new threshold against every currently active, visible in-scope window; any violation → `invalid-threshold` with **zero write**. With no visible window it may be stored; at runtime an invalid window/policy never alerts and is reported as `invalid-threshold` in status.
- **Alerting** (`lib/v2/context-watch.js`): when `pressureTokens ≥ A`, the coordinator gets one reminder via the public delivery layer (role, session, tokens/W, percent, threshold p/A, compaction point T/r/H, tier, alert count, and a suggestion to prepare a handoff and use `set-role` after user confirmation). **No automatic replacement.** Dedup is per `(teamId, role)` with session + config signature. Tier 1 is the crossing of A; each additional `ceil(5%·W)` above A is a higher tier. The same tier alerts once. A readable pressure below A resets the crossing; receding then rising again, rising to a higher tier, a role incumbent change, or a contextWatch config change re-alerts. No reading / invalid window / cold session / temporarily vacant in-scope role never resets the tier or count. Delivery failure records `lastError`, does not mark the tier, and retries next poll.
- **After every await** the watcher checks its generation and re-validates team/mode/config signature/incumbent/coordinator; the final enqueue re-reads live pressure and records the actually delivered tier, so a stale pressure drop cannot suppress a later genuine crossing. `dispose` clears timers/state and never enqueues or resurrects readings.
- **Timer**: runtime-internal poll (`contextWatchPollIntervalMs`, default 30 000 ms), started/disposed in `ctx.effect` (label `team-agency-v2: context-watch`), independent of the task watchdog; timer is unref'd. `now`/`setTimer`/`clearTimer`/`compaction` are injectable in tests.

## Temporary mute

`team_agency_team action=block-member` / `unblock-member` (coordinator only):

- The role must exist and must not be `coordinator`. Duration default **30 minutes**, range `(0, 1440]` minutes; tiny positive durations normalize to at least 1 ms. Reason is optional non-empty text.
- Persisted in `<teamRoot>/blocks-v2.json` per teamId, expires by time; repeated block updates `until`; `unblock-member` is idempotent. A corrupt file fails closed (`blocks-v2-corrupt`).
- Routing rejects the muted role's incumbent **in-team sends** (single / multi / broadcast) with `error.code="member-blocked"`, empty results, zero delivery/wake. Send re-checks mute both before and after target `ensureLive` (a mute that lands while a target is resuming still blocks delivery).
- Other members may still send **to** the muted role; `task.done`, `handoff.submit` and roster writes are unaffected. Block results state the role, until timestamp and reason, and ask the coordinator to report the state to the user. Expiry is automatic.

## Host dialogs and caller-agent binding

DSH 0.4.0-rc.1 `userQuestions.ask()` has two paths: with **no `request.agent`** it runs the root, globally-scoped `user-questions/request` waterfall; with **`request.agent`** it runs `validateAsk` → `assertLiveRoot` (`ctx.get("agents").get(agent.id) === agent`, `agent.session.header.origin !== "subagent"`) and then an **agent-scoped** waterfall (`scopeTarget(agent, agent)`). The Web UI answerer only listens on the agent-scoped path, so a neutral (agent-less) ask has no answerer on the real host (`NO_PROVIDER` → `no user-questions answerer accepted the request`).

This plugin resolves the exact live root Agent of the calling session from the host registry (`runtime.agents.get(callerSessionId)` — the same object identity `assertLiveRoot` requires, not a look-alike `exec.agent` wrapper) and passes it as `request.agent` on all three dialogs:

- `team_agency_phone` authorization: bound to the **sender/caller** agent (never the target — the target may be cold). Authorization still happens **before** any target `ensureLive`/resume; allow/always/pair then wake and deliver, while deny/timeout/late/abort/unknown still deny without waking or delivering.
- `team_agency_team create`: the three-question creation form is bound to the caller agent.
- `team_agency_team delete`: the `确认删除/取消` confirmation is bound to the caller agent.

If the registry cannot provide a live root agent for the caller (missing/non-live/subagent), the plugin keeps the original neutral ask fallback (no `agent` in the request). On the real host that path has no global answerer, so a dialog that is reached fails closed: phone → `auth-denied`, delete → `confirmation-denied` (zero deletion), and create → `confirmation-denied` (zero creation). **Exception for create**: it first enforces the teamRoot recommendation rule — with neither a `teamRoot` suggestion nor a usable caller cwd (no live caller means no cwd) it returns `invalid-args` before any dialog, even when no live caller exists; when a `teamRoot` suggestion is present (or a usable cwd exists) the form reaches the neutral ask and fails closed with `confirmation-denied`. It never crashes and never executes without an answer.

## Data files and one-time migration

New layout under `$DSH_HOME/team-agency/` and each `<teamRoot>`:

| File | Content |
| --- | --- |
| `$DSH_HOME/team-agency/teams-v2.json` | teams, roles, history, topology, contextWatch (`dsh-team-agency/teams-v2`) |
| `$DSH_HOME/team-agency/auth-v2.json` | out-of-team phone grants (starts empty on first v2 start — old pairs/trustedSenders/blocks are not migrated) |
| `$DSH_HOME/team-agency/duty-snapshots-v2.json` | role-duty snapshot per bound session |
| `<teamRoot>/tasks-v2.jsonl` | append-only task ledger (events start/delivery/done/abandon/activity) |
| `<teamRoot>/handoff/` | AGC handoff documents and `handoff-v2.jsonl` (handoff metadata/event log) |
| `<teamRoot>/reference/handoff-template.md` | handoff template (created/upgraded/kept as described above) |
| `<teamRoot>/blocks-v2.json` | temporary mute records per teamId |

**One-time automatic migration** (`lib/v2/migrate.js`, called by `createV2Runtime` before the team core reads anything):

- Trigger: `teams-v2.json` **does not exist** and the legacy `$DSH_HOME/team-agency/policy.json` exists. `policy.json` is opened **read-only** for this one migration and never modified.
- Extract active `policy.teams`: `name`, `roles` (`role`, `current`, `history`; role-level `pending`/`provisional`/`recoveries`/rotation fields are dropped), `createdAt`. The old `workspace` field is the parent workspace; the real old blackboard root is `<workspace>/team/<name>`, so `teamRoot` is normalized from that path (e.g. `D:\DSH_Workspace` + `lanyi-test` → `D:\DSH_Workspace\team\lanyi-test`). Nothing is hard-coded.
- Coordinator is that team's `coordinator` current session. Migrated defaults: `topology: {mode:"all"}`, `contextMode: "compact"` (old teams had no context preference, so watermarks stay off; compact teams carry no `contextWatch`), `instructions: ""`, `duty: ""`. Old pending/provisional creations, pairs, trusted senders, blocks, watchdogs, alerting and rotation backups are **not** migrated.
- **Pre-write validation**: teamRoot uniqueness is checked **after** the `<workspace>/team/<name>` mapping (two teams sharing one legacy workspace but mapping to different roots are accepted; a genuine mapped-root collision fails closed). Every team must have a non-vacant coordinator; each incumbent role must have exactly one open history entry whose session equals `current`; a vacant role must have no open entry; whitespace-only/untrimmed current is rejected. The final document also passes the same strict shape checks used for reading `teams-v2.json`. Any failure → `invalid-legacy-team` etc. with **no `teams-v2.json` written**, so the next start retries the same rejection instead of reading a poisoned store as `store-corrupt`.
- The write is atomic and **no-replace**: temp file in the same directory + full write loop + fsync + close, then a hard link (`linkSync(tmp, target)`) publishes it. If another start already published a `teams-v2.json` (even in the final check-to-publish window), `linkSync` fails with `EEXIST`: the loser discards its temp file, reports `already-initialized`, and never overwrites the winner's bytes or team ids. There is no exists-check→rename overwrite window.
- **Hard-link prerequisite**: `linkSync` no-replace publishing relies on the `DSH_HOME` volume supporting hard links (NTFS/ReFS etc.); FAT/exFAT and some network drives do not, in which case migration fails closed and the plugin does not activate.
- If `teams-v2.json` exists (even if corrupt) the legacy file is not read and nothing is rewritten; a corrupt v2 store fails closed (`store-corrupt`). A missing legacy policy → v2 starts empty without creating a file. A valid legacy policy with no active teams → `teams-v2.json` is initialized with `teams: []`. A corrupt legacy policy fails closed (`invalid-legacy-policy` / `invalid-legacy-team` / …).
- Legacy `tasks.md`, `decisions.md`, `roster.md`, `handoff-*.md` are **never read, written or deleted**; they stay on disk. New `tasks-v2.jsonl` starts at `t-1` and `handoff/` at `h-1` — no old high-water marks. Old authorization is revoked in v2 (`auth-v2.json` starts empty).

## Status and help

`team_agency_status` shows the caller's teams (or a named `team`): roles/current/vacant and live/cold status, open tasks with `lastActiveAt`/reminder count/next reminder/last error, active mutes with expiry, and for handoff-alert teams every in-scope active session's `tokens/W/percent/threshold/A/T/above/tier/alertCount/lastAlertAt/lastError`. Invalid windows and no-reading sessions are listed separately and never misreported. Compact teams are marked `compact` (not monitored); cold sessions are listed as skipped, never as live readings. `view=compact` returns paginated lines (`team/mode:`, `team/role:`, `team/task:`, `team/block:`, `team/water:`, `team/water-cold:`). `action=help` returns the v2 help text, including the current rate-limit rules.

## Tests

Run with an isolated `DSH_HOME` (fresh temp directory per run) so host-bound state is never touched. The six test suites live in the repository checkout under `test/`; the published npm package does not include `test/`, so run these commands from a git checkout. Use your own fresh temporary directories (placeholders below):

```powershell
$env:DSH_HOME = "<fresh empty temp directory>"
$env:DSH_TA_V2_TEST_ROOT = "<fresh temp directory for this test run>"
npm run test:all
```

`npm test`, `npm run test:all` and `npm run test:v2` all run the same six pure-Node suites (no test framework, no devDependencies):

| Suite | Checks | Focus |
| --- | --- | --- |
| `test/v2-team-core.test.mjs` | **31** | team model/validation/locks/conflicts/legacy normalization (unit) |
| `test/v2-tools.test.mjs` | **85** | delivery, send/phone/roster/team/summon/status, duty, rate limit (default 10 points/60s; single/roles[] 1 point per target; broadcast fixed 3 points all-or-nothing), mute, task watchdog races, context watch (thresholds/config/alert cycle/cold skip/delivery retry/tier drift/no-reading/dip/timers/dispose/apply), userQuestions caller-agent binding, strict single-answer dialog parsing, phone sender→target wording |
| `test/v2-task-handoff.test.mjs` | **55** | task + handoff AGC contracts, activity/watchdog/gaps/atomic logs/short-write safety |
| `test/v2-migration.test.mjs` | **13** | first-start migration from legacy policy.json: active teams, pending/provisional dropped, workspace→teamRoot mapping, shared-workspace teams mapped before root dedupe, strict current/history/coordinator consistency fail-closed with zero write, concurrent no-replace publish, read-only legacy bytes, idempotence/no overwrite, empty/missing/corrupt cases, post-migration roster/tasks/handoff t-1/h-1 |
| `test/v2-create-form.test.mjs` | **5** | creation form via host userQuestions: three questions/free-text shapes/suggestions/answer authority, cancel/timeout/abort zero creation, strict answer parsing (mode multi/unknown selected rejected even with custom; legal single+custom override accepted; missing item is not a skip), skip/blank adopts the per-question suggestion, teamRoot always recommended (args suggestion wins over caller-cwd `/team/<name>` derivation; neither cwd nor suggestion → invalid-args before the form, ask 0) |
| `test/v2-entry.test.mjs` | **3** | default v2 apply without env (8 tools, watchers start/dispose, no legacy routes/files), static cleanup/package/cordis checks |

**Total: 192 assertions.** Individual suites: `npm run test:migration`, `npm run test:form`, `npm run test:entry`; the original three remain `node test/v2-team-core.test.mjs`, `node test/v2-tools.test.mjs`, `node test/v2-task-handoff.test.mjs`.

## Known limitations / Not in this release

- **Topology**: `all` is the default, but `custom` edges are functional: `create` may pass `topology: {mode:"custom", edges:[...]}` (not asked by the creation form), routing enforces the edges, and `roster get` shows the topology. What is missing is a topology editing entry and a dedicated UI; future editing will require user confirmation.
- **No UI**: there is no web client, panel or HTTP routes in this release; a UI is future work. All interaction is through the 8 tools and host "userQuestions" dialogs.
- **No automatic replacement / rotation**: handoff-alert only reminds the coordinator (default 70% threshold, 5-percentage-point margin); auto role replacement is disabled in this first release. Task watchdog never auto-dones or auto-abandons.
- **Context-watch tiers and task-watchdog reminder counts are runtime-local** (reset on restart; durable state is `lastActiveAt` and the task ledger). No auto poke.
- **E3 compaction config reading**: the effective `dsh-compaction-basic` config may be unavailable from the plugin root scope (the standard preset mounts it in an isolated group); context watch then uses `r=0.9`, `H=32768`, and `modelPolicies` only when a config is readable/injected. This is not a claim that presets were read.
- **Host-side compatibility patches are not part of this package**: session/page compatibility patches belong to the host (for example the `system-prompt-rebuild-in-place` patch needed for full duty-block withdrawal from wire history); this package neither includes nor modifies host files, and they are not listed as package changes in this changelog.
- **Not included**: search-stream aggregation and the older mobile version (PR #194) are not part of this package.
- **Phone authorization**: default-deny and independent of topology; old pairs/trustedSenders/rememberTargets/blocks are not migrated (old authorization is revoked in 0.11.0; `auth-v2.json` starts empty).
- **Context mode** is fixed at team creation; there is no entry yet to switch an existing team's mode.
- Old 0.10.1/0.10.2 handoff/tasks/roster/decisions files are untouched and are not migrated into the v2 logs.

## Upgrading from 0.10.x

- **Old tool surface, HTTP routes and client panel are gone**: 0.11.0 registers only the 8 v2 tools and has no web client, no `./client` export, and no old routes. Old 0.10.x tool names (rotation, forensics, alerting, block, `team_session`, …) are removed from this repository and are not registered or loaded.
- **On-disk old data stays**: `policy.json`, old `tasks.md` / `decisions.md` / `roster.md` / `handoff-*.md` and any other 0.10.x "forever" data are left on disk; the plugin does **not** read, rewrite or delete them (except the one-time read-only migration of active teams from `policy.json` described above). Old authorization (`pairs`, `trustedSenders`, `rememberTargets`, `blocks`) is revoked; v2 starts with an empty `auth-v2.json`.
- **First v2 start** performs the one-time migration into the new layout (see [Data files and one-time migration](#data-files-and-one-time-migration)); later starts read only the v2 stores. New task/handoff numbering starts at `t-1` / `h-1`.

## License & Credits

- **Fork additions/modifications**: **MITNC-1.0** (MIT + No Claude, target Anthropic) — see [`LICENSE-MITNC`](LICENSE-MITNC), `Copyright (c) 2026 KX99Ex`.
- **Upstream `dsh-team-link` parts**: **MIT** — see [`LICENSE`](LICENSE), upstream copyright notices retained.
- **Credits**: this repository `dsh-team-agency` forks [`shenhuanageshei/dsh-team-link`](https://github.com/shenhuanageshei/dsh-team-link) v0.9.0; `dsh-team-link` inherited from [`PwnKY/dsh-session-link`](https://github.com/PwnKY/dsh-session-link).

Historical design documents are under [docs/](docs/).
