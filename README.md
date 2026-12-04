<div align="center">

<img src="./web/brand/dispatch-logo.png" alt="Dispatch Modules logo" width="56">

# Dispatch

**Run and watch AI agent sessions in one local app.**<br>
Start Claude Code, Codex and Gemini sessions and teams, then follow their work on the session board.

Open the session board to see your team. When a session needs your answer, select it and open **대화** (Chat).

A browser question notification opens the asking session’s chat directly. If you miss it or browser notifications are off, open **확인 필요** on the session board. Question notifications are browser-only.

**English** · [한국어](README.ko.md)

[![version](https://img.shields.io/badge/version-1.2.4-6366f1)](CHANGELOG.md#124)
[![node](https://img.shields.io/badge/node-%E2%89%A522.18-339933?logo=nodedotjs&logoColor=white)](#-quick-start)
[![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-d97757)](#-install-the-skills)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-111111)](#-install-the-skills)
[![local only](https://img.shields.io/badge/127.0.0.1-local_only-0ea5e9)](#-privacy-and-local-only)

</div>

## ✨ Features

- **Session board**. **전체** groups sessions by lead and includes a **관리자 연결 없음** group for unlinked sessions. Select a lead to see their subordinate sessions.
- **Task board**. Check the stage, ETA and assignee in each task row. The ETA shows time remaining or time overdue when available. Unassigned tasks show **맡은 사람 없음**.
- **Projects**. The sidebar shows the names and count of projects with confirmed running Dispatch services. Select a name to open that service’s board. Open the session board to see sessions.
- **Agent teams**. A lead, implementers and reviewers (Claude Code, Codex or Gemini) work in their own git worktrees. The dedicated `merge` role integrates reviewed work through the [project’s Git workflow](#remote-push-branches).
- **Branches and usage**. Open these views from the sidebar to check branches, costs and provider usage limits.

## 🚀 Quick start

You need Node.js 22.18+ and git.

```bash
git clone https://github.com/chanyee725/Dispatch.git
cd Dispatch
npm install && npm run build
mkdir -p ~/dispatch-notes && npm start -- ~/dispatch-notes
```

Open the address it prints (default `http://127.0.0.1:4330/`).

| Setting | Meaning |
|---|---|
| `<workspace>` | The folder your files live in. Create it first. |
| `DISPATCH_PORT` | Port, 4330 when unset. `DISPATCH_PORT=4340 npm start -- <workspace>`. The older name `DRAW_PORT` still works; `DISPATCH_PORT` wins when both are set. |

- Without `npm run build` the page says "Web app not built".
- When the port is taken, the server stops at once and asks for another one.

### Remote push branches

Open **Settings → 관리자와 팀 → 원격 푸시 허용 브랜치** to configure this project. Enter exact branch names, one per line (for example, `develop` and `release/stable`). Leave the list empty to use the existing GitHub pull request workflow for new cards.

1. With a nonempty list, new cards use local integration and their work branches stay local. By default the card uses the project’s integration branch if listed, then the sole listed branch. If neither applies, the lead selects a listed branch before assigning work. Existing cards keep their saved workflow and target.
2. The team reviews the full commit SHA against that target. Risky work still requires two reviewers and web approval for the same SHA and target.
3. The merge role integrates the reviewed SHA without a pull request and checks that it is an ancestor of the same local target branch. If project rules call for a remote push, the merge role pushes only that target branch.

With a nonempty list and Git 2.54+, ordinary `git push` in a Dispatch session runs a pre-push guard for the project and its worktrees alongside existing hooks. It blocks destinations outside the list, tag pushes and ref deletions. On older Git versions, follow the role instructions. The guard’s scope excludes `--no-verify` and Git commands run outside the session environment. See the [team workflow](plugin/skills/dispatch-team/reference/rules.md#git-workflows).

### Shared settings

Change a shared setting in **Settings** on any Dispatch server. Servers under the same user account on this computer use `~/.dispatch/settings.json`, so the change applies across those servers.

When you upgrade, Dispatch migrates existing shared settings once. Project-specific values stay with their projects.

## 🔌 Install the skills

Install straight from GitHub. The plugin is the repository root (as before 1.0, so the server comes with it); its skills and hooks live in `plugin/`.

**Claude Code**

```text
/plugin marketplace add chanyee725/Dispatch
/plugin install dispatch@dispatch
```

**Codex CLI**

```bash
codex plugin marketplace add chanyee725/Dispatch
codex plugin add dispatch@dispatch
```

Then say "디스패치 켜줘" (or run the `dispatch` skill) in a project. Details: [plugin/README.md](plugin/README.md).

### Coming from Atelier or Dispatch 0.x

Dispatch 1.0 is the app that was called Atelier, under the Dispatch name. Nothing is deleted on the way:

- **Atelier projects**: `<project>/.atelier` is left as it is. On start the server copies project state, including the board and settings, into `<project>/.dispatch` once no session is saved in `.atelier` (until then it keeps using `.atelier`). Old worktrees stay where they are.
- **Your defaults**: `~/.atelier/drawing.json`, `limits.json` and `prefs.json` are copied to `~/.dispatch/` once, only where `~/.dispatch/` has no such file.
- **Dispatch 0.x projects**: an existing `<project>/.dispatch` (worktrees in `wt/`) is used as it is. Stop the 0.x server first. `~/.dispatch/servers/` (the 0.x registry) is not read or written.
- **Environment**: `ATELIER_API_TIMEOUT` and `ATELIER_QUICKFIX_FILES` still work; the new names are `DISPATCH_API_TIMEOUT` and `DISPATCH_QUICKFIX_FILES`.

## 🧩 7 skills

| Skill | What it does | Say |
|---|---|---|
| `dispatch` | Start or stop the server for a project; connect Claude, Codex, Gemini | "start Dispatch" |
| `dispatch-update` | Update to the latest GitHub release and restart servers | "update Dispatch" |
| `dispatch-team` | A lead, implementers and reviewers for one issue | "run this as a team" |
| `dispatch-quickfix` | A 1–3 file change in one session | "just fix the copy" |
| `dispatch-session` | One session: start, message, interrupt, permissions | "start one session" |
| `dispatch-status` | Sessions, ETAs, stuck flags, usage limits | "what's everyone doing?" |
| `dispatch-settings` | Cost and tokens, limit guard, model per role | "change the model per role" |

## 🧭 How a team runs

Use one lead and team per feature or fix. Check the project with `GET /api/state` before routing each managed request.

1. Send follow-ups once to the lead for that same feature through [dispatch-session](plugin/skills/dispatch-session/SKILL.md#route-managed-work).
2. Start a separate lead for a new feature or fix through [dispatch-team](plugin/skills/dispatch-team/SKILL.md). Different features can run in parallel in one project. The lead creates and assigns teammates.
3. Use the lead’s report to confirm what happened. If instructions cannot be delivered or a decision needs your approval, the main session brings it to you.

Check the lead’s card or live view for **메시지 N건 대기**. The next available turn takes operator instructions in FIFO order ahead of queued teammate traffic. Batches include the latest ordinary automatic report per teammate and preserve explicit teammate messages. A final text answer has a reserved slot and runs alone first. A queued pause or stop takes effect when the lead acts on it. Set the waiting limit per lead in **Settings → 관리자와 팀 → 관리자 메시지 최대 대기** (default 20, range 1–100). The displayed count is capped at this limit. See the [lead inbox API](plugin/skills/dispatch/reference/api.md#lead-inbox) for batch limits and receipts.

When automatic replacement switches a lead to a fresh session, the handoff, teammates, task board and queued messages follow. To hand the same feature to a replacement lead, use `POST /api/tasks/:id/handoff` to transfer a task card and selected teammates to another lead in the same project. The card’s ID and stage history stay with it.

Use **Settings → 관리자와 팀 → 끝난 관리자 자동 정리** to control automatic cleanup. It defaults to on (`true`) for new projects and existing projects with no saved value. An explicit off (`false`) stays in effect.

An idle lead with at least one card qualifies for automatic cleanup once all its cards are done with verified merges and its teammates have stopped. The lead marks its cards done, stops its teammates, calls `finish` as its last tool, and sends its final report. `finish` is available with either setting. Both cleanup paths wait while the lead has a pending question, permission request, inbox item, or open ticket. The default grace period is 120 seconds. Cleanup preserves worktrees and task cards.

## 🔒 Privacy and local only

- The server listens on `127.0.0.1` only, and its code makes no outbound requests. Fonts and icons are bundled.
- It writes only inside the workspace, the git project that holds it, and `~/.dispatch/` for shared settings and usage limits.
- Agent transcripts stay in memory. Disk keeps metadata only: steps, times, model, tokens, cost, branch, commit, PR number.
- Sessions use only the CLIs you connected (`claude`, `codex`, `agy`), and the server never reads their credentials.

## 🏗 Layout

```text
server/   127.0.0.1 server: agent sessions, teams and usage (server/dispatch)
web/      React app: session board, sidebar, usage and settings
shared/   session types and helpers shared by server and web
plugin/   Claude Code and Codex plugin: 7 skills and hooks
scripts/  packaging and development utilities
test/     node:test tests, fake agent CLIs, headless e2e
```

## 🛠 Development

| Command | What it does |
|---|---|
| `npm test` | server and web logic tests (fake CLIs only) |
| `npm run build` | build the web app into `public/` |
| `npm run dev:web` | Vite dev server (`/api` goes to the server on 4330) |

Browser e2e tests are skipped unless you turn them on:

```
DRAW_E2E=1 CHROME=/path/to/chrome-headless-shell PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core npm test
```

Work is tracked in GitHub issues; changes are in [CHANGELOG.md](CHANGELOG.md).

## Not supported

- Real-time multi-user editing, remote access, accounts
- Documents, canvas, diagrams and plan runs (removed 2026-11-23)

## License notes

Third-party notices are in [NOTICE.md](NOTICE.md).
