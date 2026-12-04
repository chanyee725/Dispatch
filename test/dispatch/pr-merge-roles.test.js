// PR and merge roles (#1031): only the pr role opens PRs and only the merge role merges; both look at the open PRs
// first so one issue never gets two PRs merged. The checks live in the prompts, so these tests pin the wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ROLES, SPAWN_PROMPT, CHILD_PROMPT } from "../../server/dispatch/roles.js";
import { mergeReviewedPr } from "../../server/dispatch/merge-pr.js";

const role = id => ROLES.find(r => r.id === id);

test("pr and merge roles exist on small models and cannot spawn sessions", () => {
  const pr = role("pr");
  const merge = role("merge");
  assert.equal(pr?.name, "PR 담당");
  assert.equal(merge?.name, "머지 담당");
  for (const r of [pr, merge]) {
    assert.match(r.model, /^claude-(sonnet|haiku)-/);
    assert.ok(!r.canSpawn);
    assert.equal(r.perm, "auto");
  }
  assert.equal(new Set(ROLES.map(r => r.id)).size, ROLES.length, "role ids are unique");
});

test("the pr role checks open PRs for the same issue or branch and reports instead of opening a second one", () => {
  const p = role("pr").prompt;
  assert.match(p, /코드는 고치지 않는다/);
  assert.match(p, /gh pr list --state open --json number,headRefName,body/);
  assert.match(p, /같은 브랜치이거나 본문에 같은 Closes #<이슈>/);
  assert.match(p, /있으면 새로 열지 않고 "PR 있음 · #번호"로 보고한다/);
  // The create step comes after the check.
  assert.ok(p.indexOf("gh pr list") < p.indexOf("gh pr create --base develop"));
  assert.doesNotMatch(p, /gh pr merge/);
});

test("the merge role stops on two open PRs for one issue and checks review and risky approval first", () => {
  const p = role("merge").prompt;
  assert.match(p, /원격 PR은 너만 병합한다.*\[원격 PR 병합\] 명령으로만 한다/);
  assert.match(p, /프로젝트마다 머지 담당은 한 명이다/);
  assert.match(p, /하나라도 아니면 머지하지 않고 멈춰/);
  assert.match(p, /must-fix 없음/);
  assert.match(p, /둘 이상이면 "같은 이슈 PR 여러 개 · #a #b"로 보고하고 멈춘다/);
  assert.match(p, /risky lane이면 관리자가 사용자의 웹 병합 승인을 전했다/);
  const order = ["gh pr list --state open", "[원격 PR 병합]에 지정된 명령", 'stage: "done"', "mergeCheck.remoteTip", "병합 후 명령을 실행"];
  const at = order.map(s => p.indexOf(s));
  assert.ok(at.every(i => i >= 0), `all steps named: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, "remote proof and board closure come before local work");
  assert.match(p, /commit에는 develop에 들어간 검토 대상의 전체 SHA를 넣는다/);
  assert.match(p, /실패하면.*한 문장.*note/);
  assert.match(p, /서비스 재시작은 사용자가 결정/);
  assert.match(p, /요청 관리자 ID가 현재 parent면 정상 턴 보고로 한 번만/);
  assert.match(p, /parent가 다르거나 없으면 POST \/api\/sessions\/<lead-id>\/message/);
  assert.match(p, /x-drawing: 1/);
});

const REVIEWED = "a".repeat(40);
const MERGED = "b".repeat(40);
const PR = "163";
const REPO = "test-org/test-repo";

function ghMerge({ base = "develop", headAtPut = REVIEWED } = {}) {
  const calls = [];
  const run = async (bin, args) => {
    assert.equal(bin, "gh");
    calls.push(args);
    if (args[1] === `repos/{owner}/{repo}/pulls/${PR}`) {
      return { stdout: JSON.stringify({ base, repo: REPO, head: REVIEWED, state: "open" }) };
    }
    assert.deepEqual(args.slice(0, 6), ["api", "--method", "PUT", `repos/${REPO}/pulls/${PR}/merge`, "-f", "merge_method=merge"]);
    // With no SHA, GitHub would accept whatever is now at the PR head.
    const sha = args.find(arg => arg.startsWith("sha="))?.slice(4);
    if (sha && sha !== headAtPut) throw Object.assign(new Error("merge conflict"), { stderr: "gh: Head branch was modified. (HTTP 409)" });
    return { stdout: JSON.stringify({ merged: true, sha: MERGED }) };
  };
  return { calls, run };
}

test("the remote merge refuses a PR targeting main without sending a PUT", async () => {
  const { calls, run } = ghMerge({ base: "main" });
  const result = await mergeReviewedPr(process.cwd(), PR, REVIEWED, run);
  assert.equal(result.ok, false);
  assert.match(result.reason, /대상 브랜치가 develop이 아니에요/);
  assert.equal(calls.length, 1);
});

test("the remote merge pins the reviewed SHA and rejects a newer head at PUT time", async () => {
  const { calls, run } = ghMerge({ headAtPut: "c".repeat(40) });
  const result = await mergeReviewedPr(process.cwd(), PR, REVIEWED, run);
  assert.deepEqual(result, { ok: false, reason: "PR의 끝 커밋이 병합 요청 전에 바뀌었어요." });
  assert.deepEqual(calls[1]?.slice(6, 8), ["-f", `sha=${REVIEWED}`]);
});

test("the remote merge returns the merge commit for the reviewed develop PR", async () => {
  const { calls, run } = ghMerge();
  assert.deepEqual(await mergeReviewedPr(process.cwd(), PR, REVIEWED, run), { ok: true, commit: MERGED });
  assert.equal(calls.length, 2);
});

test("the lead hands PRs and merges to the two roles and runs neither command itself", () => {
  const merge = SPAWN_PROMPT.slice(SPAWN_PROMPT.indexOf("[병합]"), SPAWN_PROMPT.indexOf("[작업 보드]"));
  assert.match(merge, /너와 구현자는 PR을 열거나 머지하지 않는다/);
  assert.match(merge, /PR 담당\(pr\)/);
  assert.match(merge, /머지 담당\(merge\)/);
  assert.match(merge, /list_sessions\(mine: false\)/);
  assert.match(merge, /같은 프로젝트에 살아 있는 머지 담당이 있으면 새로 만들지 않고/);
  assert.match(merge, /요청 관리자 ID를 준다/);
  const cleanup = SPAWN_PROMPT.slice(SPAWN_PROMPT.indexOf("[완료]"));
  assert.match(cleanup, /전체 SHA의 mergeCheck\.ok가 true인지 확인한다.*git branch -d/);
  assert.match(cleanup, /POST \/api\/sessions\/<merge-id>\/parent/);
  assert.match(cleanup, /이번 팀에서만 썼고 idle인 머지 담당은 종료한다/);
  assert.match(cleanup, /모든 카드가 done.*마지막 도구로 finish를 호출.*턴을 끝낸다.*idle로 남지 않는다/);
  assert.doesNotMatch(SPAWN_PROMPT, /^1\. gh pr merge/m, "the lead's own merge step is gone");
  assert.doesNotMatch(SPAWN_PROMPT, /네가 병합/);
  assert.doesNotMatch(role("lead").prompt, /PR을 병합한다/);
  assert.doesNotMatch(role("impl").prompt + CHILD_PROMPT, /gh pr (create|merge)/);
});

test("team rules reserve PRs and integration for the dedicated roles and guard duplicate PRs", async () => {
  const { readFileSync } = await import("node:fs");
  const rules = readFileSync(new URL("../../plugin/skills/dispatch-team/reference/rules.md", import.meta.url), "utf8");
  assert.match(rules, /The `pr` role alone opens PRs/);
  assert.match(rules, /The shared `merge` role alone integrates reviewed work/);
  assert.match(rules, /Leads and implementers do neither/);
  assert.match(rules, /stops if another open PR covers the issue/);
  assert.doesNotMatch(rules, /The main session merges/);
});

test("runner delivers the local-only branch policy to the lead, implementer, reviewer, PR and merge roles", async () => {
  const { HubRunners } = await import("../../server/dispatch/hub-runners.js");
  const prompt = id => HubRunners.prototype.systemPrompt.call({
    root: "/project",
    team: () => ({ allowedPushBranches: ["release/stable", "develop"], replyStyle: false }),
  }, { role: id, canSpawn: id === "lead", prompt: role(id).prompt });
  assert.match(prompt("lead"), /allowedPushBranches:.*release\/stable/);
  assert.match(prompt("lead"), /PR 담당에게 맡기지 않는다/);
  assert.match(prompt("impl"), /작업 브랜치를 푸시하지 않는다/);
  assert.match(prompt("review"), /전체 SHA.*must-fix 없음/);
  assert.match(prompt("pr"), /PR을 열지 않는다/);
  assert.match(prompt("merge"), /integrationTarget/);
  assert.match(prompt("merge"), /risky.*웹 병합 승인/);
  assert.match(prompt("merge"), /merge-pr\.js".*"<pr>","<reviewedSha>"/);
  assert.doesNotMatch(prompt("impl"), /merge-pr\.js/);
});
