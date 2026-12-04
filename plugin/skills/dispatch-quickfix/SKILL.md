---
name: dispatch-quickfix
description: Land a 1–3 file change fast in Dispatch's quickfix lane — one session, no issue, branch → check → review → merge. Use for small UI moves, CSS, copy or test updates ("토스트 위치만 바꿔줘", "문구 고쳐줘", "빠른 수정"). Bigger or risky work goes to dispatch-team.
---

# Dispatch quickfix

For a managed quickfix, read `GET /api/state` first and follow [dispatch-team](../dispatch-team/SKILL.md#route-managed-work). Start a lead for the fix unless a live lead already owns that same fix. The lead assigns one worker to the quickfix and coordinates the checks and integration. Apply the [team rules](../dispatch-team/reference/rules.md) to a managed quickfix. Use the task card to choose the workflow for managed work. The lane skips a separate issue, plan gate and web-guidance lookup.

## Steps

1. Check the lane. List the files you will touch.
   Done when: the list has 1–3 files and none touches auth, data, delete or structure. Otherwise use `dispatch-team`.
2. For managed work, read the card’s `localIntegration` and `integrationTarget` before branching. When `localIntegration: true`, use the card’s exact allowed `integrationTarget` and follow the [target selection rules](../dispatch-team/reference/rules.md#local-integration-workflow) if it is unset. Pass the card ID as `taskId` when creating a dedicated Dispatch worktree for local integration. For unmanaged work or a card that omits `localIntegration`, branch off the integration branch (`develop`, else the default branch) with `git switch -c fix/<short-name>` or use the Dispatch session’s worktree branch.
   Done when: `git status` shows the work branch and a clean tree.
3. Make the change in small commits (`fix(scope): summary`, English).
   Done when: `git diff --stat <base>...` shows only the listed files.
4. Run the typecheck and the one test closest to the change (one unit file or one e2e spec), not the full suite.
   Done when: both pass. Keep the real output for the PR or task card.
5. Follow the workflow selected in step 2.
   - **GitHub PR:** Push the work branch and, for managed work, hand it to the lead for the PR role. The PR targets the integration branch and lists what changed, the checks and their results. Confirm the URL with `gh pr view --json url`. For managed work, the lead routes the reviewed candidate to the merge role. Done when `gh pr view --json state` shows `MERGED`.
   - **Local integration:** Keep the work branch local and skip the PR. Report the branch, full commit SHA and checks to the lead for review. The lead records the approved full SHA on the card at `stage: "merge"` and hands it to the merge role. Done when the reviewed SHA is an ancestor of the card’s exact integration target, including on the remote when a push is required, and the card shows `mergeCheck.ok: true` with `mergeCheck.base` equal to `integrationTarget`. Follow [the lead’s integration checks](../dispatch-team/SKILL.md#run-the-team-lead).

## When it grows

The change passes 3 files, or a check fails twice: stop, commit what you have, open a GitHub issue that names the branch and head, and move the same fix to the normal lane with its current lead (`dispatch-team`).
Append `#<issue>` to the existing card title through `POST /api/tasks` with the same card `id`, current `lead`, and updated `title`. Move the existing card to `lane: "normal"` with that update.
Done when: the issue exists, the same card ID has the issue marker, and `GET /api/state` shows that card with its current live lead.
