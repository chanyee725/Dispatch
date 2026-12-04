---
name: dispatch-session
description: Run and steer single Dispatch agent sessions — start one Claude, Codex or Gemini session in its own worktree, send it a message, interrupt, stop or remove it, change its permission mode, answer its permission prompt, and read its transcript or diff. Use for "세션 하나 띄워줘", "그 세션에 이거 전해줘", "멈춰", "권한 허락해줘", "뭐 바꿨는지 보여줘". A whole team goes to dispatch-team.
---

# Dispatch session

`<plugin-root>` is two levels above this file's folder. Every call goes through `<plugin-root>/scripts/api.sh [-C <project-root>] METHOD PATH [BODY]` (finds the port, adds `x-drawing: 1`). The server must run (`dispatch`). Full endpoint list: `../dispatch/reference/api.md`.

## Route managed work

Read the project’s `GET /api/state` before every managed request. Use the lead’s inbox once for teammate additions, pause, resume, stop, scope changes, progress and success checks on its feature. Start a separate lead for a new feature or fix through [dispatch-team](../dispatch-team/SKILL.md#route-managed-work).

1. For an existing lead, send `POST /api/sessions/<lead-id>/message '{"text":"<current instruction>","messageId":"<stable-id>"}'`. Include the exact project and server URL, the current instruction, and the [API guide](../dispatch/reference/api.md).
2. Check the receipt. HTTP 200 means accepted. `delivered: true` means the CLI has accepted the message. Reuse the original `messageId` after a transport failure or when retrying a 429 after space opens. A duplicate returns the current delivery receipt. Report blocked delivery and leave the work with the lead.
3. Expect operator instructions to reach the next available turn in FIFO order ahead of queued teammate traffic. A batch keeps the latest ordinary automatic report per teammate and retains explicit messages, session questions, review findings and notices. Image requests get a separate turn. The user’s final text answer gets a reserved slot and a turn of its own first. See the [lead inbox contract](../dispatch/reference/api.md#lead-inbox) for batch limits and recovery.
4. Use the lead’s acknowledgment for the applied state and its report for the outcome. The lead keeps paused work paused until the user authorizes resuming. A parked task resumes with a new lead after manual resume.

Let the lead finish its own session. After it marks its cards done and stops its teammates, it calls `finish` as its last tool and sends its final report. Keep the lead available for pending questions, permission requests, inbox items, or open tickets. Automatic cleanup defaults to on for new projects and existing projects without a saved value and honors an explicit off setting. See the [cleanup rules](../dispatch-team/reference/rules.md#hand-off-and-clean-up).

## Direct the user to a web question

When `questionPending` is true, tell the user which session is waiting. Give the board link `<server-url>/dispatch#agent=<encoded-session-id>` and point them to **대화** (Chat). Clicking a browser question notification opens **대화** directly. The user submits the answer in the card. For a final text question, the answer gets the next available turn on its own.

## Operate a standalone session

Use these direct operations for standalone sessions. A lead uses its own controls for its teammates.

1. Look first. `api.sh GET /api/state` → `sessions` (`id`, `name`, `role`, `provider`, `model`, `perm`, `status`, `state`, `pending`), `roles`, `models`, `providers`.
   Done when: you know the session id you act on, or that a new one is needed.
2. Start a session (only when asked). `api.sh POST /api/sessions '{"worktree":true,"items":[{"role":"impl","task":"<one task>"}]}'`. Item fields: `role` (required, one of `roles`), `n`, `model`, `effort`, `perm` (`manual` · `acceptEdits` · `auto` · `plan`), `prompt`, `task`. Leave out `perm`: the role default is `auto`. Use `manual` only when the user asks for it. The provider must show `connected: true` in `providers`; a refusal names why (limit guard, provider).
   Done when: the reply lists the new session with `status` `starting` or `running`.
3. Steer it.
   - Message: `POST /api/sessions/<id>/message '{"text":"..."}'` (wait for the current response to finish for non-lead Codex and Gemini).
   - Stop the turn, keep the session: `POST /api/sessions/<id>/interrupt`.
   - End it: `POST /api/sessions/<id>/kill`. Remove it from the list (worktree too when clean): `POST /api/sessions/<id>/remove`. All finished ones: `POST /api/sessions/clear-done`.
   - Permission mode: `POST /api/sessions/<id>/perm '{"perm":"acceptEdits"}'`. Never looser than the user chose; there is no bypass mode.
   - Attach to a lead: `POST /api/sessions/<id>/parent '{"parent":"<lead-id>"}'` (`null` detaches).
   Done when: `GET /api/state` shows the change on that session.
4. Answer an ordinary tool permission prompt only with the user's word. `pending[]` holds `requestId`, the tool and its input. Show it, ask, then `POST /api/sessions/<id>/permission '{"requestId":"...","behavior":"allow","always":false}'` (or `deny`).
   Done when: `pending` no longer holds that request.
5. Read what it did. `GET /api/sessions/<id>/messages` (transcript, memory only, gone after a restart), `GET /api/sessions/<id>/diff` (`files`, `add`, `del`, `patch`).
   Done when: the user has the answer, summarised. Do not save transcripts to files or documents.

## Rules

- Act on sessions the user named or that you started; ask before killing or removing someone else's.
- `kill` and `remove` cannot be undone; `remove` keeps the branch.
- The live board of every session is `dispatch-status`.
