---
name: dispatch-team
description: Route managed work to its Dispatch lead (관리자), who runs the team and verifies the result. Use for "팀 꾸려서 진행해", "Dispatch로 팀 돌려", a feature that spans several files, or risky work (auth, data, delete, structure). The owning lead can choose dispatch-quickfix for a 1–3 file change.
---

# Dispatch team

Use one lead and team per feature or fix. Start routing each managed request with `GET /api/state` in the project. The shared [team rules](reference/rules.md) and the project’s rules govern execution.

## Route managed work

1. Read `GET /api/state`. Match the issue number in `sessions[].issue` to a live lead, or find the existing card with the exact `#<issue>` marker in `tasks[].title` and resolve its live lead via `tasks[].lead`. For an issue-free quickfix, match the short, unique work title in `tasks[].title` and resolve its live lead the same way. Reuse only that lead. If none owns it, start a new `role: "lead"` through the [session API](../dispatch/reference/api.md#create-sessions), even if other leads are active in the project. Set `items[].issue` when the work has an issue. Put the short, unique work title, scope, team rules, candidate branch and SHA if any, checks already run, and stop condition in the first brief. The lead creates the matching card immediately if absent, before creating teammates. An issue-free quickfix becomes visible by title once its card exists. A launch brief counts as delivery of that request.
2. Send teammate additions, pause, resume, stop, scope changes, progress and success checks for that same feature to its lead through [dispatch-session](../dispatch-session/SKILL.md#route-managed-work). The lead applies the latest instruction when received and manages its teammates.
3. Report the lead’s verified result. If delivery fails, report the concrete blocker. When a Dispatch session is waiting for the user, give the waiting status and the asking session’s location on the web board. The user answers in that session’s **대화** (Chat) tab. The main session leaves execution, validation, and board updates with the lead and uses its evidence without routinely polling or inspecting worktrees.

## Run the team (lead)

The lead chooses the smallest lane and owns the team’s result. Use the project’s role models and consider the team’s available usage before adding roles. Quickfix is one worker for a 1–3 file change. Normal work uses one implementer and one reviewer. Risky work uses one implementer and two reviewers, with the user's approval in the lead’s web question card before merging.

1. Read the card’s `localIntegration` and `integrationTarget` before assigning roles. When `localIntegration: true`, use its exact allowed target and [set it before assigning work if unset](reference/rules.md#local-integration-workflow). Pass the card ID as `taskId` when creating dedicated worktrees for that card. Use `create_sessions` or `DISPATCH_PORT=<port> <skill-dir>/scripts/add.sh "<lead name or id>" <role> "<task>" [model]`. Reuse already assigned roles.
2. Match the full candidate SHA to the review and check reports. Use `list_sessions(mine: false)` to reuse a live merge role in the same project. Include the requesting lead ID in the merge brief.
   - **GitHub PR (card omits `localIntegration`):** Hand off PR creation and integration to their dedicated roles. Verify that the PR was merged at the reviewed head.
   - **Local integration (`localIntegration: true`):** Keep the work branch local and skip the PR role. Have a fresh reviewer compare the full candidate SHA with the exact target and get the required `must-fix 없음` verdicts and any risky approval for that SHA and target. Record the same SHA as `commit` at `stage: "merge"`. Hand off the branch, full SHA, verdicts, target, task ID, lane and any required approval to the merge role.
3. Verify integration before marking the card `done`. For local integration, require `git merge-base --is-ancestor <full SHA> refs/heads/<integrationTarget>`. If the project requires a push, push only the integration target. Fetch that exact branch from each configured push destination and verify the same SHA is an ancestor of each fetched tip. Close the card with the reviewed full SHA and require `mergeCheck.ok: true` and `mergeCheck.base` equal to `integrationTarget` before cleanup.
4. Delete the merged local branch after verified integration and card closure. Stop finished teammates after handing off any shared merge role. When no questions, permission requests, inbox items, or open tickets are pending, call `finish` as the last tool and send the final report. See the [cleanup and handoff rules](reference/rules.md#hand-off-and-clean-up).

`<skill-dir>` is this file’s folder. The project server must be running for session operations. The server can refuse new Claude sessions at the limit guard. Relay the refusal. Keep secrets out of task briefs.
