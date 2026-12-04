# Dispatch HTTP API

Base URL `http://127.0.0.1:4330` (or `$DISPATCH_PORT`). JSON in and out. Every non-GET request needs the header `x-dispatch: 1`; without it the server answers 403. Errors come back as `{ "error": "<message>" }` with an HTTP error status — relay the message to the user as-is. The lead inbox adds backpressure fields on HTTP 429 as described below.

```bash
H=(-H 'content-type: application/json' -H 'x-dispatch: 1')
```

## Read

Read `GET /api/state` for the current project, its team settings and task cards.

| Request | Returns |
|---|---|
| `GET /api/state` | `project`, `roles`, `perms`, `models`, `providers`, `limits`, `settings`, `sessions`, `tasks`, `tickets`. `limits` (Claude windows) is shared by every server on this machine. `settings.team.allowedPushBranches` is the current project’s list and defaults to `[]`. |
| `GET /api/sessions/<id>/messages` | `{ session, messages }` — the session's transcript entries for the current server run (kinds: `user`, `assistant`, `tool`, `tool_result`, `perm`, `error`, `system`). Transcripts live in memory only: after a server restart they are gone, and disk keeps metadata only (step states, times, model, token counts, cost, branch, commit, PR number) |
| `GET /api/sessions/<id>/diff` | `{ files, add, del, untracked, patch }` for the session's worktree |
| `GET /api/usage` | `{ days }` — last 14 days of cost and tokens per model and role. `days[].sessions` maps a session id to `{ name, role, cost }` spent that day (Claude sessions; days recorded before this field existed omit it) |
| `GET /api/projects` | `{ projects: [{ port, name, path, current }] }` — only this server's project (`current: true`). Drawing keeps no `~/.dispatch/servers/` registry and does not probe other ports; a project's server is found by `<project>/.dispatch/server.pid` and `server.port`. |
| `GET /api/events` | Server-sent events: `snapshot`, `session`, `message`, `limits`, `providers`, `settings`, `removed`, `tasks`, `tickets`, `notification-offer`. `limits` also fires when another Dispatch server on this machine wrote newer limits to `~/.dispatch/limits.json`. |

A session object carries `id`, `name`, `role`, `provider`, `model`, `effort`, `perm`, `status` (`starting` · `running` · `waiting` · `idle` · `done` · `error`), `branch`, `cwd`, `parent`, `last` (its own latest answer, not messages sent to it), `stall` (team watchdog warning or null), `stuck` (per-session stuck flag or null, below), `interrupted` (cut off by a restart, resumed on start), `turns`, `usage`, `cost`, `ctx`, `ctxWindow`, `pending` (open tool permission or structured question requests).

Monitoring fields, decided on the server so every view agrees:

- `leadInboxCount` is the number of entries waiting for a lead, capped at `settings.team.maxLeadInbox`, excluding the reserved final text answer. It is zero for other sessions and finished leads. It appears in session objects and `session` events. The queue contents stay in memory.
- `state` — `working` (a turn is running) · `waiting` (an open request or a final question needs a person) · `waiting-teammate` (a question addressed to another session or a lead waiting for active teammates) · `stuck` (see below) · `failed` (last turn ended in an error) · `resting` (turn finished, nothing asked) · `done`.
- `asksUser` is true when the last turn ended with a question for the user. This applies to leads, attached teammates and standalone sessions. A final question addressed to another active session in the same project follows the internal route. The question text stays in memory.
- `questionPending` is true when a waiting session has a recognized structured question in `pending`, or a final user question and no open requests. Use it to point the user to `<base-url>/dispatch#agent=<encoded-session-id>` and the **대화** (Chat) tab.
- `stateSince` — epoch ms when the session entered its current `state`.
- `attention` — `{ level: "bad" | "warn", reason, since }` for `failed`, `waiting` and `stuck`; `null` otherwise. For `stuck`, `reason` is `stuck.label` and `since` is `stuck.sinceMs`.
- `burn` — `{ perHour, windowMin }`: dollars per hour over the last 30 minutes (`windowMin` is the span actually measured, shorter for a young session or after a server restart). `perHour` is `null` for the first 5 minutes; `burn` is `null` for sessions that report no cost (Codex, Gemini). The server recomputes it every minute and sends a `session` event when it changed, so an idle session decays to 0 without any activity of its own.
- `burnWarn` — `null`, or `{ reasons, advice, … }` when spending needs a look. `reasons` holds `spike` (≥ 3× the median $/h of the project's sessions, and at least $1/h; adds `ratio`, `medianPerHour`) and/or `longLived` (context ≥ 60 % and running ≥ 3 hours; adds `ctxShare`, `hours`). `advice` is `swapLead` for a lead session — start a fresh lead and hand over — and `null` otherwise.
- `longRun` — `null`, or `{ mtok, sinceMs }` once the session has processed `handoffMTokens` million tokens in total (input + cache read + cache write + output); `attention` then reads `오래 쓴 세션이에요 (누적 NM 토큰). 새 세션으로 바꿔 주세요` (warn) unless a stronger state or the context guard applies. It stays until the session is removed: replace the session, rotation does not clear it. The lead's `list_sessions` shows `mtok` and `long`.
- `ctxHigh` — `null`, or `{ pct, sinceMs }` once the session's context is at or over the `ctxHandoff` guard; `attention` then reads `컨텍스트를 N% 썼어요` (warn) unless a stronger state applies. Cleared when the session continues in a fresh CLI session.
- `stuck` — `null`, or why the session looks stuck:
  - `{ reason: "repeat-fail", label, count, key, kind, sinceMs }` — the same check command (test, build, lint, typecheck, e2e) failed `count` times in a row (`stuckFails`, default 3). `key` is a 12-hex hash of the normalised command (env assignments and redirections dropped; `cd` steps kept, so another directory is another command); `kind` is the activity label (`e2e 실행`, `단위 테스트`, `빌드`, …). A command whose exit code can't tell pass from fail — a pipe without `set -o pipefail` (`npm test | tail`) or `||` — is not counted and leaves the count as it was. A pass of that command, or of any check of the same `kind`, clears it. Command text and output are never stored.
  - `{ reason: "silent", label, sinceMs }` — `running` with no output or tool event for `stuckSilentMinutes` (default 10). The next event clears it.

  `label` is Korean UI copy (`e2e가 3번 연속 실패했어요`). `sinceMs` is epoch ms (first failure, last event). A `session` event goes out when a flag appears, changes reason or command, or clears; a growing `count` is updated in place and rides on the next event, so one loop is one alert. Checked on every tool result and every 30 s.

## Create sessions

Read the project’s `GET /api/state` before routing each managed request. Match the issue number in `sessions[].issue` to a live lead, or find the existing card with the exact `#<issue>` marker in `tasks[].title` and resolve its live lead via `tasks[].lead`. For an issue-free quickfix, match the short, unique work title in `tasks[].title` and resolve its live lead the same way. For the same feature, send the request once to that lead’s inbox. For a new feature or fix, create just its lead, even when another lead is active. Set `items[].issue` when the work has an issue. For an issue-free quickfix, put the work title in the first brief and have the lead create its matching card before spawning teammates. A quickfix is visible by title once its card exists. When it moves to the normal lane with a new issue, keep its lead. Append `#<issue>` to the existing card title through `POST /api/tasks` with the same card `id`, current `lead`, and updated `title`. For example, `Fix layout #123` matches issue 123.

```bash
curl -s -X POST http://127.0.0.1:4330/api/sessions "${H[@]}" -d '{
  "worktree": true,
  "items": [
    { "role": "lead", "issue": 123, "task": "Own issue #123. Scope: add refund receipts. Done when the reviewed change is integrated." }
  ]
}'
```

Per item: `role` (required), `n` (copies, default 1), `model`, `effort` (one of the model's `efforts`), `perm` (`manual` · `acceptEdits` · `auto` · `plan`), `prompt` (replaces the role prompt), `issue` (issue number exposed on the session in `GET /api/state`), `task` (replaces `commonPrompt` for this item). Omitted fields use the role defaults. Returns `{ sessions: [...] }`.

For local integration, use `worktree: true` and pass `items[].taskId` (MCP `create_sessions.sessions[].taskId`) for the parent lead’s open card. The server starts the worktree at the tip of the card’s exact local `integrationTarget`. A task ID outside the parent’s open cards, a missing or disallowed target, or a target absent from the local branches returns 400.

## Control a session

| Request | Body | Effect |
|---|---|---|
| `POST /api/sessions/<id>/message` | `text`, optional `images` and `messageId` | Accepts an operator follow-up into the [lead inbox](#lead-inbox) even while the lead is working. Other sessions receive follow-ups directly. For non-lead Codex and Gemini sessions, wait for the current response to finish. |
| `POST /api/sessions/<id>/to-lead` | `text`, optional `messageId` | Accepts a teammate’s explicit message into its lead’s inbox. Requires an active sender with an attached lead. Called by `message_lead`. |
| `POST /api/sessions/<id>/parent` | `{ "parent": "<lead-id>" \| null }` | Attaches a session to a lead (or detaches it). The lead then receives the session's finished turns as reports and sees it in `list_sessions`. Refused when the target is not a lead or already has 8 open children. |
| `POST /api/sessions/<id>/perm` | `{ "perm": "manual" \| "acceptEdits" \| "auto" \| "plan" }` | Changes the session's permission mode. A live Claude process switches at once; otherwise (and for Codex) the next turn starts in it. The transcript and context stay. |
| `POST /api/sessions/<id>/permission` | `{ "requestId", "behavior": "allow" \| "deny", "always": false }` | Answers a pending ordinary Claude permission request. For the web card’s structured answers, include `answers` as described below. |
| `POST /api/sessions/<id>/interrupt` | — | Stops the current turn; the session stays open. |
| `POST /api/sessions/<id>/kill` | — | Ends the session (`done`). |
| `POST /api/sessions/clear-done` | — | Removes every finished session (`done` or `error`) the same way. Returns `{ removed }`. |
| `POST /api/sessions/<id>/remove` | — | Removes a session from the list, with its tasks; its worktree too when nothing uncommitted is left (the branch stays). The lead does this through `stop_session` with `remove: true`. |

### Web question cards

Direct the user to the asking session’s **대화** (Chat) tab. The browser sends the answer to the session that asked.

1. For a structured question, the card sends `POST /api/sessions/<id>/permission` with the `requestId` from `pending`, `behavior: "allow"` and a string-valued `answers` object keyed by zero-based position (`"question:0"`, `"question:1"`). To decline, the card sends `behavior: "deny"` with the same request ID. Claude receives its `AskUserQuestion` answers. Codex handles `item/tool/requestUserInput` and MCP form elicitation with supported string fields or string choices. Unsupported elicitation schemas and URL mode are canceled. Ordinary tool approvals still follow the provider’s permission rules.
2. For a final text question, the card sends `POST /api/sessions/<id>/message` with `text` to the same session. Gemini headless uses this path. If `agy` emits a usable question event and reports only question tools as blocked, Dispatch turns it into a text card. A [queued final text answer](#lead-inbox) gets the next available turn on its own.
3. For browser notifications, the live `notification-offer` event carries `question: true`, the `sessionId`, and a `requestId` for an immediate structured-question offer. Clicking opens the session’s **대화** tab and selects that request when it is still pending. Question alerts are browser-only. Open the board’s **확인 필요** group if no notification appears.

### Lead inbox

Use this inbox for the lead’s own feature, including results from the shared merge role. A same-feature handoff transfers the existing card and selected teammates to a replacement lead. Start an independent feature with its own lead and card.

1. **Order.** An available lead takes operator instructions first, in first-in, first-out (FIFO) order. The remaining entries follow arrival order. Only the latest pending ordinary automatic turn report per teammate is included, at that report’s arrival position. Explicit teammate messages, session questions, lifecycle and interruption notices, scoped review findings and resolutions, and session-length warnings keep their own entries.
2. **Batch size.** The lead takes a batch in one turn, with up to 32,000 UTF-16 code units of queued text, separators and an optional board note. The board note appears at most once and is capped at 4,000 UTF-16 code units. A first entry over the batch limit is sent by itself. Overflow entries stay whole in the queue. A message with images gets its own turn with its text. Claude accepts up to four PNG, JPEG, GIF or WebP images per request as `images: [{ mediaType, data }]`, with up to 5 MiB of base64 per image. Text is optional with images.
3. **Final text answers.** A waiting session reserves one answer outside the ordinary waiting limit. It takes the answer alone before other queued entries. A different ID for a second pending answer gets HTTP 409. If the answer’s delivery fails, retry its original ID to resume it. A fresh operator instruction can also resume delivery with the accepted answer first. Structured answers use the permission route above.
4. **Holds and capacity.** Permission and user prompts, team holds and provider guards can pause delivery. The lead reports when it applies a queued pause, stop or scope change. There is no per-message cancellation. A fresh operator instruction can resume a queue held after an interruption or delivery failure. A full inbox can resume a pending batch and still return 429 for the new instruction. Automatic reports stay pending in the teammate’s memory even at the limit and can follow it to a new lead.

Reuse a stable `messageId` when retrying either inbox route. IDs are case-sensitive and use 1–128 ASCII letters, digits, underscores, dots or hyphens. HTTP generates an ID when omitted and returns no ID, so provide one before sending if you may need to retry. During the current server run, operator IDs are tracked per recipient and explicit teammate IDs per sender. The same text sent with different IDs is treated as separate requests. Waiting entries and receipts stay in memory until server restart.

| HTTP result | Meaning |
|---|---|
| 200 `{ ok: true, delivered: false }` | Accepted for delivery. The CLI has yet to accept it. |
| 200 `{ ok: true, delivered: true }` | Handed to the CLI. Check the lead’s acknowledgment for application of the instruction. |
| 200 `{ ok: true, delivered, duplicate: true }` | This ID was already accepted. `delivered` reflects the current receipt and the retry adds no entry. |
| 429 `{ error, code: "lead_inbox_full", waiting, limit }` | The request was declined. Retry with the same ID when space is available. |

On a failed CLI delivery, the batch stays queued and receipts remain `delivered: false`. Items leave the queue after successful delivery, including the older ordinary reports represented by the latest report in the batch.

## Task board

| Request | Body | Effect |
|---|---|---|
| `GET /api/timeline` | — | `{ now, windowMs, sessions }` for the 세션 board's 타임라인 view. `sessions` maps each session id to its state changes `[[at, state], …]` (oldest first; `state` is one of `working` · `waiting` · `waiting-teammate` · `stuck` · `failed` · `resting` · `done`) over the last `windowMs` (2 hours), starting with the entry in effect when the window opens. Only times and state codes are kept — at most 200 per session, stored with the session in `.dispatch/state.json` and left out of `GET /api/state` and `session` events. |
| `GET /api/tasks` | — | `{ tasks }`: each lead's board — `id`, `lead`, `title`, `stage` (`plan` · `impl` · `review` · `test` · `merge` · `done` · `blocked`), `owner`, `createdAt`, `stageAt`, `stages` (`[{ stage, at }]`, oldest first: each stage the task entered and when — stage and time only, last 40), `etaAt`, `etaSetAt` (when the eta was last set), `note`, `blockedReason` (when set), `commit`, `mergeCheck`, `stuck` and the [local integration fields](#local-integration) when set. Done tasks drop off after six hours. `stuck` is `null`, `{ reason: "stage-mismatch", label, stage, activity, count?, sinceMs }` (stage `plan`/`impl` while the owner session loops on failing tests, or has run tests for `stuckMismatchMinutes`, default 10; `stuckMismatchMinutes: 0` turns off both) or `{ reason: "over-eta", label, stage, etaMinutes, sinceMs }` (elapsed since the eta was set passed `stuckEtaRatio` × the eta, default 1.5; `sinceMs` is when it crossed). The owner is matched by session name. A `tasks` event goes out only when a flag appears, changes or clears. |
| `POST /api/tasks` | `{ "id"?, "lead", "title", "stage"?, "owner"?, "eta_minutes"?, "note"?, "blocked_reason"?, "commit"?, "integrationTarget"? }` | Creates a task (by `title`) or updates one (by `id`). What the lead’s `set_task` calls. A new task returns `open`, the lead’s other open tasks. In the PR workflow, `commit` can be a branch name or commit hash. Closing with a commit checks ancestry on `origin/develop` for repositories with a remote, or on the local integration branch without a remote. Closing abandoned PR-workflow work with no commit (`""` clears it) sets `mergeCheck.ok` to `null`. See [local integration](#local-integration) for its SHA and target checks. |
| `POST /api/tasks/<id>/remove` | — | Deletes a task. |
| `GET /api/branches` | — | `{ base, commits, tips }` for the 브랜치 page. `base` is the integration branch (`develop`, else `main`/`master`). `commits` (newest first, at most 80): `hash`, `short`, `parents`, `author`, `at`, `subject`, `merge`. `tips`, one per shown branch (live sessions' `dispatch/*` branches, else the eight most ahead, plus `base`): `branch`, `hash`, `short`, `base`, `active`, `ahead` / `behind` (commits only on the branch / only on `base`), `lastAt` (tip commit time), `state` (`open` · `merged` — on `base` after commits of its own · `empty` — nothing committed; `null` for `base`). |

To set `stage: "blocked"`, supply a nonempty, single-line `blocked_reason` of at most 200 characters after trimming. The server falls back to the request's `note`, then to the saved `blockedReason` when those fields are omitted or null. An invalid or missing reason returns 400. Leaving `blocked` clears `blockedReason`. Existing blocked cards remain editable without resending the stage, and the board can display their existing `note`.

### Local integration

Inspect `localIntegration` and `integrationTarget` on the card returned by `GET /api/tasks` or in `GET /api/state`.

1. A new card gets `localIntegration: true` when the project’s `allowedPushBranches` is nonempty. With no explicit target, Dispatch uses the existing integration branch if allowed (`develop`, then `main` or `master`, then the current branch), then the sole allowed branch. If neither applies, `integrationTarget` is `null` until the lead supplies an allowed name. PR-workflow cards omit these fields. Existing cards keep their workflow and saved target after settings edits.
2. To set the target, pass `integrationTarget` to `POST /api/tasks` or MCP `set_task` when creating a card or on an existing local card whose target is unset. An explicit target takes precedence over automatic selection on create. The value must be on the current allowlist and cannot change once set. Invalid targets or use on a PR-workflow card return 400. `localIntegration` is server-assigned.
3. After review, record the full 40-character commit SHA as `commit` at `stage: "merge"`. To close, request `stage: "done"` with the same SHA. Dispatch checks that the target is still allowed and the SHA is an ancestor of the exact local branch. This verifies local integration. A failed check keeps the card open and records `mergeCheck` with `ok: false`, `commit`, `base`, `reason` and `at`. On success, `mergeCheck.ok` is `true` and `base` is `integrationTarget`.

### Park and resume work

Park an unfinished card to save it as an open ticket. Use the ticket ID to start it again with a fresh lead and a new card in `plan`.

| Request | Body | Effect |
|---|---|---|
| `POST /api/tasks/<id>/park` | `{ reason, lead?, commonPrompt?, revisions? }` | Returns `{ ticket }`. `reason` is required and uses the same single-line, 200-character rule as `blocked_reason`. The board omits `lead`; when supplied, it must match the card's lead. `commonPrompt` is the original instruction for cards without a saved one (up to 32,000 characters). `revisions` adds up to 30 entries with optional or null `branch` and a required `sha` of 7–40 hex digits each. |
| `GET /api/tickets` | — | Returns `{ tickets }` with parked and usage-limit tickets, newest first. Includes every open ticket and non-open entries updated within the last 3 days, excluding in-progress parking. |
| `POST /api/tickets/<id>/resume` | — | Returns `{ ticket, leadId, taskId }` once the new lead starts. The new card has `sourceTicketId`. Repeating a completed resume returns the same IDs. |

Parking saves the original instruction, revisions and last board note before removing the card and its team. It keeps branches and worktrees with uncommitted work. Retrying by the same source task ID returns the same ticket. A parked ticket survives server restarts and stays open until a successful manual resume. The lead receives a brief with the saved details and the new task ID.

A parked ticket returns `kind: "parked"`, `id`, `sourceTaskId`, `lead`, `folder`, optional `lane`, `title`, `reason`, `note`, `revisions` (entries with nullable `branch` and `sha`), `status` (`open` or `resumed`), `createdAt` and `updatedAt` (epoch ms). After resume it also returns `resumedLeadId` and `resumedTaskId`. The saved instruction and lead settings stay server-side. Supply work instructions and board metadata only.

- Park returns 400 for invalid input, 404 for a missing task, or 409 for a done task, a lead mismatch, an attached session that cannot lead, or a task or team that changed during the save.
- Resume returns 404 for a missing or usage-limit ticket and 409 if parking is still in progress. Invalid saved launch settings can return 400, and a provider usage hold returns 409. Other lead startup failures return 503 and leave the ticket open. Either write can return 503 on a storage failure. Retry with the same ID.

Usage-limit tickets retain their existing shape without a `kind` field. The HTTP list returns `id`, `lead`, `status`, `reason`, `resetAt`, `createdAt`, `updatedAt` and `items` (`{ title, stage }` each). The state snapshot and `tickets` event also carry the existing usage-ticket details. The board shows open tickets of both kinds. After the usage window resets and the guard clears, Dispatch returns open usage tickets to their existing leads or marks them `orphaned` if their lead is gone or done.

## Providers and settings

| Request | Body | Effect |
|---|---|---|
| `POST /api/providers/<claude\|openai>/login` | — | Connects in Dispatch. Returns `{ connected: true }` when the CLI was already logged in; otherwise starts the CLI's browser login and `providers.<id>.busy` turns true until it finishes. |
| `POST /api/providers/<id>/cancel` | — | Cancels a running browser login. |
| `POST /api/providers/<id>/logout` | `{ "cli": false }` | Disconnects in Dispatch; `cli: true` also logs the CLI out. |
| `POST /api/providers/openai/key` | `{ "key": "..." }` | Codex API-key login, piped straight to `codex login --with-api-key`. Only for keys the user enters in the UI themselves. |
| `POST /api/providers/refresh` | — | Re-reads CLI login status. |
| `POST /api/settings` | `{ "guard": { "enabled", "five", "seven" }, "team": { … } }` | Limit guard thresholds (0–1) and team settings from the 설정 page: `rotateLead` / `rotateOthers` (turns before a fresh CLI session, 0 = off), `ctxHandoff` (context guard in percent of the window, 0 or 30–95, default 70: a Claude session crossing it mid-turn is told once to commit and wrap up, and any session over it continues in a fresh CLI session at its next message whatever its turn count), `handoffMTokens` (session length guard in million tokens processed, 0 or 2–500, default 15: a teammate's lead is told once to stop it and give the rest to a fresh teammate; a lead is told to hand over, mid-turn when running, else with its next message), `maxChildren` (1–16), `maxLeadInbox` (1–100, default 20, ordinary waiting entries per lead for admission and display), `replyStyle`, `shareDeps`, `dropWorktrees` (booleans), `autoRemoveDone` (boolean, default true: a teammate whose report reached its lead and that waits on nothing is stopped and removed after the grace period unless the lead writes to it; leads and errored sessions are never removed) and `autoRemoveGraceSec` (10–3600, default 120), `roleModels` (`{ role: modelId }`, `null` resets), stuck thresholds `stuckFails` (0–20), `stuckSilentMinutes` (0–240), `stuckMismatchMinutes` (0–240), `stuckEtaRatio` (1–10, one decimal); 0 turns a check off. Saved per project; the matching `DISPATCH_*` env vars only seed the defaults. |

Send `{"team":{"allowedPushBranches":["develop","release/stable"]}}` to `POST /api/settings` with `x-dispatch: 1` to replace this project’s list. The response exposes the saved list as `team.allowedPushBranches`. Read it through `GET /api/state` at `settings.team.allowedPushBranches`. Omitting the field preserves its value. Send `[]` to return new cards to the GitHub PR workflow.

Supply an array of up to 100 valid exact Git branch names, each at most 255 characters. Dispatch deduplicates names and returns 400 for invalid input such as a wildcard or a `refs/`-qualified name. The list is stored per project even when other team settings are shared across servers. See the [team workflow](../../dispatch-team/reference/rules.md#git-workflows) for the push guard and role rules.

Set `team.autoRemoveFinishedLeads` to control automatic lead cleanup. The default is `true` for new projects and existing projects without a saved value. An explicit `false` stays in effect. Automatic cleanup uses `autoRemoveGraceSec` and waits while a question, permission request, inbox item, or open ticket is pending.

## Manager MCP tools

`lead` sessions get an MCP server named `dispatch` (its `list_sessions` / `get_session` include `leadInboxCount` and `ctxPct`, the share of the context window in use) with `list_roles`, `create_sessions`, `list_sessions`, `get_session`, `send_message`, `set_task`, `park_task`, `list_tickets`, `resume_ticket`, `stop_session`, `finish`. `set_task` accepts and returns the waiting reason as `blocked_reason` and returns `merge_check` when it was asked to close a task as done. It accepts the optional `integrationTarget` and returns both `localIntegration` and `integrationTarget` for local cards. Sessions created through `create_sessions` have `parent` set to the manager’s ID.

Call `finish` with no arguments as the last tool after marking owned cards done and stopping teammates. If it returns `{ ok: true }`, send the final report. The lead’s cleanup waits for that report and the grace period. A pending question, permission request, inbox item, or open ticket blocks cleanup. A refused request returns `{ ok: false, reason }`.

The lead and the board use the same park and resume routes.

| Tool | Arguments | Returns |
|---|---|---|
| `park_task` | `task_id`, `reason`, optional `common_prompt` and `revisions` | `{ ticket }`. Sends the calling lead's ID as `lead` and maps `common_prompt` to `commonPrompt`. |
| `list_tickets` | None | `{ tickets }` filtered to `status: "open"`, including usage-limit tickets. |
| `resume_ticket` | `ticket_id` | `{ ticket, leadId, taskId }` for a parked ticket. |

Every other session gets the same server with one tool, `message_lead`. It sends an explicit teammate message and keeps each accepted ID as a separate entry. For inbox requests, both `message_lead` and `send_message` return `{ ok: true, delivered, message_id }` with `duplicate: true` on a repeat. A full inbox returns `{ ok: false, code: "lead_inbox_full", waiting, limit, message_id }`. Pass the original `message_id` on retries. If you omit it, the tool generates one and returns it with the inbox result.
