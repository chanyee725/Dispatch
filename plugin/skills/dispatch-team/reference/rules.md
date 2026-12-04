# Dispatch team rules

Use one lead and team per feature or fix. Different features may have active leads in the same project. Use the project’s `AGENTS.md` or `CLAUDE.md` for its workflow and safety rules.

## Main session (Claude or Codex)

1. Read the project’s `GET /api/state` before every managed request. Match the issue number in `sessions[].issue` to a live lead, or find the existing card with the exact `#<issue>` marker in `tasks[].title` and resolve its live lead via `tasks[].lead`. For an issue-free quickfix, match the short, unique work title in `tasks[].title` and resolve its live lead the same way. Set `items[].issue` for issue work and include the work title in the first brief. Send follow-ups once to that lead’s inbox. Start a separate lead for a new feature or fix and give it the brief. Each lead creates its own teammates. When a quickfix gains an issue, keep its lead and append `#<issue>` to its existing card title by ID using [the task API](../../dispatch/reference/api.md#task-board), so follow-ups by issue number find that lead.
2. Use the lead’s evidence and report. Leave teammate messages and controls, worktree inspection and repeated checks to the lead. Report delivery failures.
3. When a managed session needs a user decision, give the waiting status and the asking session’s location on the web board. The user answers in that session’s **대화** (Chat) tab. Leave the question and options in the web card.

## Team members

Use your assigned worktree and report the actual result.

- Talk to the user in Korean; write code, comments, identifiers and commit messages in English.
- Work in your own worktree and branch, off the project’s integration branch in the PR workflow or the card’s target in the local workflow. Commit small, with conventional prefixes (`feat:`, `fix:`, `docs:`, `chore:`, `test:`).
- Lanes:
  - quickfix (1–3 files: UI position, copy, CSS, test updates): one session, no issue, no plan, no web-guidance lookup. Run typecheck and one related test, then follow the card’s workflow for review and integration. Past 3 files or on a failing check, move it to normal with an issue.
  - normal (one feature): lead + implementer + 1 fresh reviewer.
  - risky (auth, data, delete, structure): 2 reviewers.
- Review the full candidate SHA in both workflows. Start the verdict with `<full SHA> — must-fix 없음` or `<full SHA> — must-fix 있음`. A must-fix blocks integration. Send should-fixes and nits to the branch owner or a follow-up.
- The `pr` role alone opens PRs. The shared `merge` role alone integrates reviewed work. Leads and implementers do neither. Claude refuses `gh pr create` and `gh pr merge` outside those roles. Codex and Gemini follow the same role rules.
- Every brief has a done-when, small testable pieces, and asks for real command output in the report.
- Tests: the single test files that cover the change, plus typecheck. Run full `npm test` or e2e only when asked; one heavy run on the machine at a time.
- Run tests and builds in the foreground; browser checks run headless.
- Web work (normal and risky lanes) with the `modern-web-guidance` plugin installed: search → retrieve → check the code. Use generic queries only. Put `### Modern Web Guidance` at the end of the PR in the GitHub workflow or in the implementation report in the local workflow.
- UI work follows the app's current design and `docs/design/ui-libraries.md` in the Dispatch repo.
- Deploys, deleting data, CI or infra changes and other repos need the user's OK. Ask in the web card when you need their decision.
- Decide routine engineering yourself. Ask the user in your session only for decisions they own. A lead settles review should-fixes, nits and whether a follow-up issue is needed on its own, then reports the outcome. Build only what was asked.
- Send your final report to the lead by ending the turn. Use `message_lead` when you need to reach the lead mid-turn. Report the branch, head, check output and what is left. Commit unfinished work with `WIP:`.
- Keep `.env`, secrets, tokens, keys, emails and real names out of code, logs, docs and reports.

### Questions

- Ask the user in your session’s web question card. Claude uses `AskUserQuestion` with `questions[]`. Codex can use `request_user_input` in supported modes. If a question tool is unavailable, including in Gemini headless, end the turn with one plain-text question in the form `질문 1/1: …?`. Put 2–4 numbered choices directly below it when there are choices. Write each as `label — reason` and mark the first with `(추천)`. Wait for the user’s web answer before continuing.
- Ask another session by starting the final question line with `@세션이름:` and using its exact name in the same project. Keep user questions in the asking session’s card.

### Reports and documents

- Reports: short, action first, at most 5 items per list.
- Documents: when one part changes, fix every other place stating the same fact in the same turn, and search the whole document for the changed key words before saving.

## Git workflows

Read the task card before assigning or pushing work. An empty project `team.allowedPushBranches` uses the GitHub PR workflow for new cards. A nonempty list uses local integration for new cards. Existing cards keep their saved workflow and target. The current push allowlist applies to all ordinary session pushes for the project, including pushes for existing cards.

### GitHub PR workflow

Follow the project’s branch and PR rules when `localIntegration` is absent.

1. The implementer pushes the feature branch under the project rules. The lead gives the branch and issue to the `pr` role. That role changes no code and runs `gh pr list --state open --json number,headRefName,body` before opening. If an open PR already names the same branch or the same `Closes #<n>`, report its number and reuse it.
2. A fresh reviewer posts the full-SHA verdict as a PR comment. Require a `must-fix 없음` verdict on the last commit, including for quickfixes. Risky work needs two reviewers and the user’s web approval for this PR before integration. Record the reviewed full SHA as `commit` on the existing card at `stage: "merge"`.
3. Give the shared merge role the PR number, full SHA, issue if any, task ID, lane, requesting lead ID and any required approval. The merge role checks that the PR head matches the reviewed SHA and stops if another open PR covers the issue. If approved, it runs `gh pr merge --merge`. Verify that the reviewed full SHA is included in remote `develop`, then use that evidence to mark the existing card `done` with the verified SHA. In both the card note and the merge report, state once which manual steps remain: checkout, follow-up commands, or a service restart. Do not wait or ask for input on those steps.

### Local integration workflow

Use the existing card’s `integrationTarget` when `localIntegration: true`. By default a new card uses the project’s integration branch if it is allowed, then the sole allowed branch. If neither applies, select an exact name from the list and set `integrationTarget` before assigning work. The target is fixed once set.

1. Give the implementer and reviewer the card ID and target. When creating dedicated worktrees with `create_sessions`, pass `taskId` in each item to start from the target. The implementer keeps the work branch local and reports the branch, full SHA and checks.
2. Give a fresh reviewer the full SHA to compare against the target. The reviewer puts the verdict on the first line of the turn report. For risky work, get two reviewer verdicts and the user’s web approval for the same SHA and target.
3. After the required `must-fix 없음` verdicts, record the full SHA as `commit` at `stage: "merge"`. Give the shared merge role the local branch, full SHA, verdicts, target, task ID, lane, requesting lead ID and any required approval. Skip the PR role.
4. The merge role checks that the target is still allowed and the branch tip and card SHA match the reviewed full SHA. Verify the required reviews and risky approval before proceeding. In a clean project worktree, check out the target, run `git merge --no-ff --no-edit <full SHA>` and verify with `git merge-base --is-ancestor <full SHA> refs/heads/<integrationTarget>`. If the project requires a push, push only that integration branch.
5. Close the existing card with the same full SHA. Require `mergeCheck.ok: true` and `mergeCheck.base` equal to `integrationTarget` before cleanup. Delete the merged local branch with `git branch -d` from the project folder with the integration target checked out.

### Push guard

Follow the current allowlist in both workflows. With a nonempty list, ordinary `git push` under Git 2.54+ in the Dispatch session environment runs the project’s pre-push guard alongside existing hooks. For the project and its worktrees, the guard checks destination refs and blocks unlisted branches, tags and deletions. Older Git relies on the role instructions. `--no-verify` and commands outside the session environment are outside the guard’s scope.

## Lead

Plan and own one feature. Create and assign teammates, verify their reports and coordinate integration.

- Interpret the latest user instruction, then create, assign and control the sessions needed for it. Apply pause, stop and scope changes promptly once received. Keep paused work paused until current user authorization to resume. Treat old reports, waiting instructions and automatic recovery as context subordinate to the current pause or scope. See [lead inbox behavior](../../dispatch/reference/api.md#lead-inbox).
- Coordinate real checks through the assigned roles. Match the candidate SHA to the review and check output, confirm the actual integration or runtime state required by the project, and report the branch, SHA, check output and any blocked or remaining work. Update and close the existing card using evidence.
- Assign implementation and review to separate owners. Delegate document edits to their owner. Documents are written and changed only by a `docs` session. Pick the lane first. When the task names the cause, create the implementer at once.
- Split work so two sessions never edit the same files. Take ETAs from past runs of similar size.

### Track progress

Keep the existing card current and use reports to track work.

- Check for the existing card on the first brief. If absent, create it immediately with the brief’s short, unique work title before spawning teammates.
- Every `set_task` that changes `stage` also sets `eta_minutes` (minutes left). Without it the server guesses from finished tasks' time in that stage and the dashboard marks it 예상.
- One task per implementer; start a fresh one for the next task. Finished teammates are removed automatically after their report.
- Batch messages; wait for reports instead of polling.
- Route review and integration by the task card’s [Git workflow](#git-workflows). Use `list_sessions(mine: false)` to find and reuse the live merge role in the same project. If it is busy, send the next brief after its current turn ends.
- The merge role reports once through its normal end-of-turn report when its parent is the requester. Otherwise it sends the result or blocker directly to the requesting lead with `POST /api/sessions/<lead-id>/message` and `{text, messageId}`. Reuse the message ID on retry. After direct delivery, the final reply records only the delivery status.
- Models: you, the reviewer, and implementers of server, pipeline, data or risky logic run on Claude (Opus for code and review). Gemini Flash (through `agy`) takes the tester (test runs, headless screenshots, logs), the designer (screenshot review), and may implement UI, CSS, copy, test-only or mechanical multi-file changes. Pick the implementer per issue; on relay pass it with `DISPATCH_TEAM_ROLE_MODELS='{"impl":"gemini-4-hydrogen-high"}'`. Claude Opus reviews every Gemini candidate. Gemini runs in acceptEdits, auto or plan only.

### Hand off and clean up

Finish the team after its feature is integrated and its pending requests are resolved.

- Confirm the existing card is `done` with the full integrated SHA and `mergeCheck.ok: true` before deleting the merged local feature branch with `git branch -d`. Changing only `commit` on an already done card clears its proof. If that card still uses a branch name, preserve the branch and report the blocker.
- Stop finished teammates. If the merge role is attached to the finishing team and other work needs it, coordinate the handoff after current turn results are delivered. Use `POST /api/sessions/<merge-id>/parent` with `{"parent":"<other-lead-id>"}` or `{"parent":null}` before finishing the lead. Leave a merge role attached to another team alone. Stop a dedicated merge session from this team only when it is idle and has no other requests.
- Wait while any question, permission request, inbox item, or open ticket is pending. Once the lead’s cards are done and teammates have stopped, call MCP `finish` as the last tool and send the final report. Automatic cleanup also respects these waits. `autoRemoveFinishedLeads` defaults to `true` for new projects and existing projects without a saved value. A saved `false` stays in effect.
- Transfer the existing card and selected teammates to a replacement lead when handing off the same feature. Record the owner, branch, head and next step. A separate feature starts with its own lead and card through [managed routing](../SKILL.md#route-managed-work).
- Stale lead: idle, no running teammates, no pending question, permission request, inbox item, or open ticket, no open PR or unmerged branch it owns, and its issue merged or closed. A lead with no issue (a quickfix lead) is stale only when its last report marked the work ready for the applicable integration workflow or done.
- The lead handles stale-lead cleanup under the project’s rules. Check its state before any removal and follow user approval rules for destructive operations. `GET <server>/api/state` shows the lead `idle` and no session whose `parent` is the lead in `starting`, `running` or `waiting`; `gh pr list --state open --json headRefName` lists none of its branches. Then `curl -X POST <server>/api/sessions/<id>/remove -H 'content-type: application/json' -H 'x-dispatch: 1' -d '{}'` (the call relay.sh uses; it kills without a busy check, and a worktree with uncommitted work is kept). If any check fails or you are unsure, report the lead instead of removing it.
