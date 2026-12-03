---
name: dispatch-quickfix
description: Land a 1–3 file change fast in Dispatch's quickfix lane — one session, no issue, branch → check → review → merge. Use for small UI moves, CSS, copy or test updates ("토스트 위치만 바꿔줘", "문구 고쳐줘", "빠른 수정"). Bigger or risky work goes to dispatch-team.
---

# Dispatch quickfix

For a managed quickfix, read `GET /api/state` first and follow [dispatch-team](../dispatch-team/SKILL.md#route-managed-work). Start a lead for the fix unless a live lead already owns that same fix. The lead assigns one worker to the quickfix and coordinates the checks and integration. Apply the [team rules](../dispatch-team/reference/rules.md) to a managed quickfix. The lane uses the PR as its record and skips a separate issue, plan gate and web-guidance lookup.

## Steps

1. Check the lane. List the files you will touch.
   Done when: the list has 1–3 files and none touches auth, data, delete or structure. Otherwise use `dispatch-team`.
2. Branch off the integration branch (`develop`, else the default branch): `git switch -c fix/<short-name>`. A Dispatch session uses its own worktree branch.
   Done when: `git status` shows the new branch and a clean tree.
3. Make the change in small commits (`fix(scope): summary`, English).
   Done when: `git diff --stat <base>...` shows only the listed files.
4. Run the typecheck and the one test closest to the change (one unit file or one e2e spec), not the full suite.
   Done when: both pass. Keep the real output for the PR.
5. Push the branch. For managed work, hand it to the lead for the PR role. The PR targets the integration branch and lists what changed, the check commands and their result.
   Done when: `gh pr view --json url` prints the URL.
6. Integrate through the project’s workflow. For managed work, the lead routes the reviewed candidate to the merge role.
   Done when: `gh pr view --json state` shows `MERGED`.

## When it grows

The change passes 3 files, or a check fails twice: stop, commit what you have, open a GitHub issue that names the branch and head, and move the same fix to the normal lane with its current lead (`dispatch-team`).
Append `#<issue>` to the existing card title through `POST /api/tasks` with the same card `id`, current `lead`, and updated `title`. Move the existing card to `lane: "normal"` with that update.
Done when: the issue exists, the same card ID has the issue marker, and `GET /api/state` shows that card with its current live lead.
