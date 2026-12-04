// The server closes board tasks whose work already landed (#930): commit on develop, a merged PR tied to the
// task, or a closed issue it names. Scratch git repo (one commit) and the fake gh only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Hub } from "../../server/dispatch/hub.js";
import { Store } from "../../server/dispatch/dispatch-store.js";
import { SharedLimits } from "../../server/dispatch/limits.js";
import { createIssueList } from "../../server/dispatch/issues.js";
import { closeEvidence, taskIssue } from "../../server/dispatch/task-close.js";
import { FAKE_MARKER } from "../../server/dispatch/cli.js";
import { attentionItems } from "../../shared/dispatch/attention.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = p => { const d = mkdtempSync(path.join(tmpdir(), p)); dirs.push(d); return d; };

function scratchRepo() {
  const dir = tmp("drawing-autoclose-");
  const g = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "develop");
  g("config", "user.name", "Test"); g("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(dir, "a.txt"), "a\n"); g("add", "."); g("commit", "-qm", "init");
  const head = g("rev-parse", "HEAD");
  g("checkout", "-qb", "feat/903-open");
  writeFileSync(path.join(dir, "b.txt"), "b\n"); g("add", "."); g("commit", "-qm", "wip");
  g("checkout", "-q", "develop");
  // Branched off develop, nothing committed: an ancestor of develop, but no finished work.
  g("branch", "feat/904-fresh");
  // Committed and merged into develop: finished work.
  g("checkout", "-qb", "feat/905-done");
  writeFileSync(path.join(dir, "c.txt"), "c\n"); g("add", "."); g("commit", "-qm", "done");
  g("checkout", "-q", "develop"); g("merge", "-q", "--no-ff", "-m", "merge 905", "feat/905-done");
  return { dir, head, g };
}

function fakeGh(scenario) {
  const bin = tmp("drawing-autoclose-gh-");
  const file = path.join(bin, "gh");
  writeFileSync(file, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(path.join(HERE, "../fixtures/fake-cli/gh.mjs")).href)});\n`);
  chmodSync(file, 0o755);
  writeFileSync(path.join(bin, FAKE_MARKER), "");
  const sc = path.join(bin, "scenario.json");
  writeFileSync(sc, JSON.stringify(scenario));
  const log = path.join(bin, "calls.jsonl");
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
  return { env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_SCENARIO: sc, FAKE_CLI_LOG: log }, calls };
}

async function makeHub(root) {
  const store = new Store(root);
  await store.load();
  store.save = () => {};
  const hub = new Hub({ root, store, models: [], roles: [], port: 0, limits: new SharedLimits(path.join(root, ".limits.json")),
    spawnCli: () => { throw Object.assign(new Error("no CLI in this test"), { code: "ECLIDENIED" }); } });
  return { hub, store };
}

const M = 60_000;
const task = (id, over) => ({ id, lead: null, title: id, stage: "merge", createdAt: 0, stageAt: 0, stages: [{ stage: "merge", at: 0 }],
  owner: null, etaAt: Date.now() - 30 * M, etaSetAt: Date.now() - 60 * M, note: "", updatedAt: Date.now(), ...over });

test("taskIssue: the branch's issue, else a #N that ends the title; mentions elsewhere do not count", () => {
  assert.equal(taskIssue({ title: "E680: board (#930)", commit: "feat/77-x" }), 77);
  assert.equal(taskIssue({ title: "E680: board (#930)" }), 930);
  assert.equal(taskIssue({ title: "fix lint #12" }), 12);
  assert.equal(taskIssue({ title: "E931: #930 후속" }), null);
  // Leads' own titles start with the issue (2026-11-20); a leading "PR #N" is a PR, not an issue.
  assert.equal(taskIssue({ title: "#879 세션 보드 대시보드 카드화" }), 879);
  assert.equal(taskIssue({ title: "PR #907 리뷰 nit 정리" }), null);
  assert.equal(taskIssue({ title: "#12abc 아님" }), null);
  assert.equal(taskIssue({ title: "board (#879 회귀 수정)" }), null);
  assert.equal(taskIssue({ title: "E680: no number", commit: "abc1234" }), null);
  assert.equal(taskIssue({ title: "a&#39;b" }), null);
});

test("closeEvidence: no evidence keeps the task open with a reason", async () => {
  const none = { verify: async () => ({ ok: false, reason: "x 커밋이 아직 develop에 없어요" }), prs: [], issueState: async () => "open" };
  let r = await closeEvidence({ title: "plain" }, none);
  assert.equal(r.ok, false);
  assert.match(r.reason, /커밋과 이슈 번호가 없어/);
  r = await closeEvidence({ title: "thing", stage: "merge", commit: "feat/5-x" }, { ...none, branchState: async () => "merged", prs: null });
  assert.equal(r.ok, false);
  assert.match(r.reason, /아직 develop에 없어요/);
  // An open or closed-unmerged PR is no evidence.
  r = await closeEvidence({ title: "#5" }, { ...none, prs: [{ pr: { number: 9, state: "closed" }, issues: new Set([5]) }] });
  assert.equal(r.ok, false);
});

test("closeEvidence does not match other work (#930 review)", async () => {
  const verify = async c => ({ ok: true, commit: "a".repeat(40), base: "develop" });
  const closedIssues = async n => (n === 930 || n === 879 ? "closed" : "open");
  const merged = [{ pr: { number: 930, state: "merged", branch: "feat/12-other" }, issues: new Set([12]) },
    { pr: { number: 940, state: "merged", branch: "feat/930-board" }, issues: new Set([930]) }];
  const opts = { verify, prs: merged, issueState: closedIssues };
  // A title that only mentions other issues: their closed issue or merged PR is not this task's evidence.
  for (const title of ["E931: #930 후속", "board (#879 회귀 수정)", "E931: #930 and #879 follow-up work"]) {
    const r = await closeEvidence({ title, stage: "merge" }, opts);
    assert.equal(r.ok, false, title);
  }
  // Issue #12 is not PR #12, and PR #930 is not issue #930: a task on issue 950 matches neither.
  let r = await closeEvidence({ title: "x (#950)", stage: "merge" }, { ...opts, prs: [{ pr: { number: 950, state: "merged" }, issues: new Set([7]) }] });
  assert.equal(r.ok, false);
  r = await closeEvidence({ title: "x (#12)", stage: "merge" }, { ...opts, prs: [{ pr: { number: 12, state: "merged" }, issues: new Set() }] });
  assert.equal(r.ok, false);
  // The PR closing the task's own issue is evidence.
  r = await closeEvidence({ title: "x (#12)", stage: "merge" }, opts);
  assert.deepEqual([r.ok, r.via, r.pr], [true, "pr", 930]);
  // A fresh branch (no commits) is an ancestor of develop but not finished work, in any stage.
  for (const stage of ["plan", "impl", "merge"]) {
    r = await closeEvidence({ title: "x", stage, commit: "feat/77-fresh" }, { ...opts, prs: [], branchState: async () => "empty" });
    assert.equal(r.ok, false, stage);
    assert.match(r.reason, /feat\/77-fresh 브랜치에 새 커밋이 없어요/);
  }
  // A hash named during plan/impl is not evidence yet; in review it is.
  r = await closeEvidence({ title: "x", stage: "impl", commit: "abc1234" }, { ...opts, prs: [] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /계획·구현 단계라/);
  r = await closeEvidence({ title: "x", stage: "review", commit: "abc1234" }, { ...opts, prs: [] });
  assert.deepEqual([r.ok, r.via], [true, "commit"]);
});

test("auto close: commit on develop, merged PR, closed issue → done with evidence; no evidence → stays open", async () => {
  const { dir, head } = scratchRepo();
  const gh = fakeGh({
    "pr list": [
      { number: 950, state: "MERGED", headRefName: "feat/901-thing", body: "" },
      { number: 951, state: "OPEN", headRefName: "feat/903-open", body: "Closes #903" },
    ],
    "902": { number: 902, state: "CLOSED" },
    "903": { number: 903, state: "OPEN" },
  });
  const issues = createIssueList({ cwd: dir, env: gh.env });
  const { hub, store } = await makeHub(dir);
  store.data.tasks = {
    a: task("a", { title: "E1: by commit", commit: head.slice(0, 7), stage: "review" }),
    b: task("b", { title: "E2: by PR (#901)", stage: "review" }),
    c: task("c", { title: "by issue #902" }),
    d: task("d", { title: "#903 still open", commit: "feat/903-open" }),
    e: task("e", { title: "no refs at all" }),
    f: task("f", { title: "#902 blocked", stage: "blocked", etaAt: null }),
    g: task("g", { title: "E3: fresh branch", commit: "feat/904-fresh", stage: "impl" }),
    h: task("h", { title: "E4: #902 후속", stage: "impl" }),
    i: task("i", { title: "E5: merged branch", commit: "feat/905-done", stage: "impl", lead: "gone" }),
    j: task("j", { title: "E6: hash in impl", commit: head, stage: "impl" }),
  };
  const events = [];
  hub.on("tasks", () => events.push("tasks"));

  const closed = await hub.autoCloseTasks(issues);
  assert.deepEqual(closed.sort(), ["a", "b", "c", "i"]);
  const t = store.data.tasks;
  assert.equal(t.a.stage, "done");
  assert.deepEqual([t.a.mergeCheck.ok, t.a.mergeCheck.via, t.a.mergeCheck.commit, t.a.mergeCheck.base], [true, "commit", head, "develop"]);
  assert.match(t.a.mergeCheck.evidence, /커밋 [0-9a-f]{7}이 develop에 있어요/);
  assert.deepEqual([t.b.stage, t.b.mergeCheck.via, t.b.mergeCheck.evidence], ["done", "pr", "PR #950이 병합됐어요"]);
  assert.deepEqual([t.c.stage, t.c.mergeCheck.via, t.c.mergeCheck.evidence], ["done", "issue", "이슈 #902이 닫혔어요"]);
  // Merged branch with its own commits closes even when its lead session is gone.
  assert.deepEqual([t.i.stage, t.i.mergeCheck.via], ["done", "commit"]);
  // Fresh branch, a title that only mentions #902, and a hash named in impl stay open.
  for (const id of ["g", "h", "j"]) assert.equal(t[id].stage, "impl", id);
  assert.match(t.g.autoCheck.reason, /브랜치에 새 커밋이 없어요/);
  for (const id of ["a", "b", "c", "i"]) {
    assert.equal(t[id].etaAt, null);
    assert.equal(t[id].stuck, null);
    assert.equal(t[id].stages.at(-1).stage, "done");
  }
  // No evidence: stage kept, reason recorded, nothing in mergeCheck.
  assert.equal(t.d.stage, "merge");
  assert.equal(t.d.mergeCheck, undefined);
  assert.match(t.d.autoCheck.reason, /병합 근거가 없어 열어 뒀어요/);
  assert.match(t.e.autoCheck.reason, /커밋과 이슈 번호가 없어/);
  assert.equal(t.f.stage, "blocked");
  assert.equal(events.length, 1);
  // Only gh metadata calls: one pr list, one issue list, issue views.
  for (const c of gh.calls()) assert.ok(["pr list", "issue list", "issue view"].includes(c.args.slice(0, 2).join(" ")), c.args.join(" "));

  // Closed tasks get no late row; the open one's late row says why it was not closed.
  const rows = attentionItems({ sessions: [], tasks: Object.values(t), limits: null, now: Date.now(), stateOf: () => "resting" });
  assert.deepEqual(rows.filter(r => r.kind === "late").map(r => r.key).sort(), ["t:d", "t:e", "t:g", "t:h", "t:j"]);
  assert.match(rows.find(r => r.key === "t:d").reason, /예상 시간을 넘겼어요 · 병합 근거가 없어/);

  // A second run with nothing new changes nothing.
  assert.deepEqual(await hub.autoCloseTasks(issues), []);
  assert.equal(events.length, 1);
});

test("auto close without the gh feed still closes by commit, and runs one at a time", async () => {
  const { dir, head } = scratchRepo();
  const { hub, store } = await makeHub(dir);
  store.data.tasks = { a: task("a", { commit: head }), b: task("b", { title: "x (#5)" }) };
  const [first, second] = await Promise.all([hub.autoCloseTasks(null), hub.autoCloseTasks(null)]);
  assert.deepEqual(first, ["a"]);
  assert.deepEqual(second, []);
  assert.equal(store.data.tasks.b.stage, "merge");
  assert.match(store.data.tasks.b.autoCheck.reason, /PR 정보를 읽지 못했어요/);
});

for (const mode of ["automatic", "explicit"]) {
  for (const change of ["candidate", "lead", "card"]) {
    test(`${mode} close discards merge proof when the ${change} changes during verification`, async () => {
      const { dir, head } = scratchRepo();
      const { hub, store } = await makeHub(dir);
      const current = task("a", { commit: head, lead: "L" });
      store.data.tasks = { a: current };
      const close = mode === "automatic"
        ? hub.autoCloseTasks()
        : hub.setTask("L", { id: "a", stage: "done", commit: head });
      if (change === "candidate") await hub.setTask("L", { id: "a", commit: "feat/903-open" });
      if (change === "lead") current.lead = "next";
      if (change === "card") store.data.tasks.a = { ...current };

      if (mode === "automatic") assert.deepEqual(await close, []);
      else await assert.rejects(close, { status: 409 });
      assert.equal(current.stage, "merge");
      assert.equal(store.data.tasks.a.mergeCheck, undefined);
      if (change === "candidate") assert.equal(current.commit, "feat/903-open");
    });
  }
}

test("remote merge closes the candidate even while local develop needs a fast-forward", async () => {
  const { dir, head, g } = scratchRepo();
  const remote = tmp("drawing-autoclose-remote-");
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "origin", remote);
  g("reset", "--hard", head);
  g("update-ref", "refs/remotes/origin/develop", head);
  const candidate = g("rev-parse", "feat/905-done");
  const remoteTip = execFileSync("git", ["-C", remote, "rev-parse", "develop"], { encoding: "utf8" }).trim();
  g("branch", "feat/906-fresh", remoteTip);
  writeFileSync(path.join(dir, "a.txt"), "uncommitted\n");
  const { hub, store } = await makeHub(dir);
  const gh = fakeGh({});
  const issues = createIssueList({ cwd: dir, env: gh.env });
  store.data.tasks = {
    auto: task("auto", { commit: "feat/905-done", stage: "impl" }),
    manual: task("manual", { commit: candidate, stage: "blocked" }),
    fresh: task("fresh", { commit: "feat/906-fresh", stage: "impl" }),
  };

  assert.deepEqual(await hub.autoCloseTasks(issues), ["auto"]);
  assert.equal(store.data.tasks.auto.stage, "done");
  assert.match(store.data.tasks.auto.mergeCheck.evidence, /origin\/develop에 있어요.*로컬 develop.*fast-forward/);
  assert.equal(store.data.tasks.fresh.stage, "impl");
  assert.match(store.data.tasks.fresh.autoCheck.reason, /새 커밋이 없어요/);

  const manual = await hub.setTask(null, { id: "manual", stage: "done" });
  assert.deepEqual([manual.stage, manual.mergeCheck.ok, manual.mergeCheck.localSync, manual.mergeCheck.remoteTip],
    ["done", true, "behind", remoteTip]);
  assert.equal(g("rev-parse", "HEAD"), head);
  assert.equal(g("rev-parse", "refs/remotes/origin/develop"), head);
  assert.equal(readFileSync(path.join(dir, "a.txt"), "utf8"), "uncommitted\n");
});

test("manual close checks the live origin candidate instead of its stale tracking ref", async () => {
  const { dir, g } = scratchRepo();
  const remote = tmp("drawing-autoclose-remote-");
  const writer = tmp("drawing-autoclose-writer-");
  const branch = "feat/905-done";
  const tracking = `refs/remotes/origin/${branch}`;
  const merged = g("rev-parse", branch);
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "origin", remote);
  g("update-ref", tracking, merged);
  g("clone", "-q", "-b", "develop", remote, writer);
  const writeGit = (...args) => g("-C", writer, ...args);
  writeGit("config", "user.name", "Test");
  writeGit("config", "user.email", "test@example.invalid");
  writeGit("commit", "--allow-empty", "-qm", "unmerged work");
  const live = writeGit("rev-parse", "HEAD");
  writeGit("push", "-q", "origin", `${live}:refs/heads/${branch}`);
  const { hub, store } = await makeHub(dir);
  store.data.tasks = {};

  for (const commit of [`origin/${branch}`, tracking]) {
    store.data.tasks.manual = task("manual", { commit, stage: "blocked" });
    const manual = await hub.setTask(null, { id: "manual", stage: "done" });
    assert.deepEqual([manual.stage, manual.mergeCheck.ok, manual.mergeCheck.commit], ["blocked", false, live]);
  }
  store.data.tasks.manual = task("manual", { commit: merged, stage: "blocked" });
  const pinned = await hub.setTask(null, { id: "manual", stage: "done" });
  assert.deepEqual([pinned.stage, pinned.mergeCheck.commit], ["done", merged]);

  writeGit("push", "-q", "origin", `${live}:refs/heads/develop`);
  store.data.tasks.manual = task("manual", { commit: `origin/${branch}`, stage: "blocked" });
  const integrated = await hub.setTask(null, { id: "manual", stage: "done" });
  assert.deepEqual([integrated.stage, integrated.mergeCheck.commit, integrated.mergeCheck.localSync],
    ["done", live, "behind"]);
  assert.equal(g("rev-parse", tracking), merged);
  assert.equal(existsSync(path.join(dir, ".git", "FETCH_HEAD")), false);
});

test("manual and automatic close keep cards open when stale origin/develop is missing remotely", async () => {
  const { dir, g } = scratchRepo();
  const remote = tmp("drawing-autoclose-remote-");
  const candidate = g("rev-parse", "feat/905-done");
  g("branch", "-m", "main");
  g("init", "-q", "--bare", remote);
  g("push", "-q", remote, "main");
  g("remote", "add", "origin", remote);
  g("update-ref", "refs/remotes/origin/develop", g("rev-parse", "main"));
  const { hub, store } = await makeHub(dir);
  const issues = createIssueList({ cwd: dir, env: fakeGh({}).env });
  store.data.tasks = {
    auto: task("auto", { commit: "feat/905-done" }),
    manual: task("manual", { commit: candidate, stage: "blocked" }),
  };

  const manual = await hub.setTask(null, { id: "manual", stage: "done" });
  const closed = await hub.autoCloseTasks(issues);
  assert.deepEqual([manual.stage, manual.mergeCheck.ok, closed, store.data.tasks.auto.stage],
    ["blocked", false, [], "merge"]);
  assert.match(manual.mergeCheck.reason, /origin\/develop/);
  assert.match(store.data.tasks.auto.autoCheck.reason, /origin\/develop/);
});

for (const candidate of ["SHA", "feat/x", "origin/feat/x", "refs/remotes/origin/feat/x"]) {
  for (const mode of candidate.includes("origin/") ? ["manual"] : ["manual", "automatic"]) {
    test(`${mode} close keeps the ${candidate} candidate open when origin only has the feature branch`, async () => {
      const { dir, g } = scratchRepo();
      const remote = tmp("drawing-autoclose-remote-");
      g("switch", "-q", "feat/905-done");
      g("branch", "-m", "feat/x");
      g("branch", "-D", "develop");
      g("init", "-q", "--bare", remote);
      g("push", "-q", remote, "feat/x");
      g("remote", "add", "origin", remote);
      const commit = candidate === "SHA" ? g("rev-parse", "HEAD") : candidate;
      const { hub, store } = await makeHub(dir);
      const stage = mode === "manual" ? "blocked" : candidate === "SHA" ? "merge" : "impl";
      store.data.tasks = { a: task("a", { commit, stage }) };

      if (mode === "manual") {
        const card = await hub.setTask(null, { id: "a", stage: "done" });
        assert.equal(card.stage, stage);
        assert.equal(card.mergeCheck.ok, false);
        assert.match(card.mergeCheck.reason, /origin\/develop/);
      } else {
        assert.deepEqual(await hub.autoCloseTasks(), []);
        assert.equal(store.data.tasks.a.stage, stage);
        assert.match(store.data.tasks.a.autoCheck.reason, /origin\/develop/);
      }
    });
  }
}

for (const prefix of ["upstream/", "refs/remotes/upstream/"]) {
  test(`manual close keeps ${prefix}feat/x open when its tracking ref is stale`, async () => {
    const { dir, g } = scratchRepo();
    const remote = tmp("drawing-autoclose-remote-");
    const branch = "feat/x";
    g("clone", "-q", "--bare", dir, remote);
    g("remote", "add", "origin", remote);
    g("remote", "add", "upstream", remote);
    g("switch", "-qc", branch, "feat/905-done");
    g("push", "-q", remote, branch);
    g("update-ref", `refs/remotes/upstream/${branch}`, "HEAD");
    g("commit", "--allow-empty", "-qm", "unmerged work");
    g("push", "-q", remote, branch);
    const { hub, store } = await makeHub(dir);
    store.data.tasks = { a: task("a", { commit: prefix + branch, stage: "blocked" }) };

    const card = await hub.setTask(null, { id: "a", stage: "done" });
    assert.equal(card.stage, "blocked");
    assert.equal(card.mergeCheck.ok, false);
    assert.match(card.mergeCheck.reason, /SHA/);
  });
}

for (const prefix of ["", "refs/remotes/"]) {
  const candidate = `${prefix}origin/team/feat/x`;
  test(`manual close keeps ${candidate} open when another origin branch is merged`, async () => {
    const { dir, g } = scratchRepo();
    const origin = tmp("drawing-autoclose-remote-");
    const team = tmp("drawing-autoclose-remote-");
    g("clone", "-q", "--bare", dir, origin);
    g("init", "-q", "--bare", team);
    g("push", "-q", origin, "feat/905-done:refs/heads/team/feat/x");
    g("push", "-q", team, "feat/903-open:refs/heads/feat/x");
    g("remote", "add", "origin", origin);
    // New Git rejects adding overlapping names, but repositories can still have this older configuration.
    g("config", "remote.origin/team.url", team);
    g("config", "remote.origin/team.fetch", "+refs/heads/*:refs/remotes/origin/team/*");
    g("fetch", "-q", "origin/team");
    const { hub, store } = await makeHub(dir);
    store.data.tasks = { a: task("a", { commit: candidate, stage: "blocked" }) };

    const card = await hub.setTask(null, { id: "a", stage: "done" });
    assert.equal(card.stage, "blocked");
    assert.equal(card.mergeCheck.ok, false);
    assert.match(card.mergeCheck.reason, /SHA/);
  });
}

for (const operation of [
  ["merge", "-q", "--ff-only", "origin/develop"],
  ["cherry-pick", "--ff", "feat/905-done"],
]) {
  test(`automatic close keeps the card open after a fast-forward by ${operation[0]}`, async () => {
    const { dir, head, g } = scratchRepo();
    const remote = tmp("drawing-autoclose-remote-");
    const branch = "feat/906-sync-only";
    g("clone", "-q", "--bare", dir, remote);
    g("remote", "add", "origin", remote);
    g("fetch", "-q", "origin");
    g("switch", "-qc", branch, head);
    g(...operation);
    assert.equal(g("rev-parse", "HEAD"), g("rev-parse", operation.at(-1)));
    const { hub, store } = await makeHub(dir);
    const issues = createIssueList({ cwd: dir, env: fakeGh({}).env });
    store.data.tasks = { auto: task("auto", { commit: branch, stage: "impl" }) };

    assert.deepEqual(await hub.autoCloseTasks(issues), []);
    assert.equal(store.data.tasks.auto.stage, "impl");
    assert.match(store.data.tasks.auto.autoCheck.reason, /새 커밋이 없어요/);
  });
}

test("a blocked merger closes from the reviewed remote SHA and preserves unmerged and held work", async () => {
  const { dir, head, g } = scratchRepo();
  const remote = tmp("drawing-autoclose-remote-");
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "origin", remote);
  const remoteTip = g("rev-parse", "develop");
  const candidate = g("rev-parse", "feat/905-done");
  g("switch", "-q", "--detach", head);
  g("update-ref", "refs/heads/develop", head, remoteTip);
  g("switch", "-q", "develop");
  writeFileSync(path.join(dir, "a.txt"), "uncommitted edit\n");
  const { hub, store } = await makeHub(dir);
  const blocked = () => ({ stage: "blocked", blockedReason: "기본 체크아웃 갱신에 실패했어요",
    stages: [{ stage: "merge", at: 0 }, { stage: "blocked", at: 1 }] });
  store.data.tasks = {
    merged: task("merged", { ...blocked(), commit: candidate }),
    open: task("open", { ...blocked(), commit: g("rev-parse", "feat/903-open") }),
    impl: task("impl", { ...blocked(), commit: head, stages: [{ stage: "impl", at: 0 }, { stage: "blocked", at: 1 }] }),
    abbreviated: task("abbreviated", { ...blocked(), commit: candidate.slice(0, 7) }),
    held: task("held", { ...blocked(), commit: candidate, lead: "held-lead" }),
    parked: task("parked", { ...blocked(), commit: candidate }),
  };
  hub.holdTeam = lead => lead === "held-lead";
  const parked = await hub.parkTask("parked", { reason: "사용자가 작업을 보류했어요." });
  assert.deepEqual(await hub.autoCloseTasks(), ["merged"]);
  assert.equal(store.data.tasks.parked, undefined);
  assert.equal(store.data.tickets[parked.id].status, "open");
  const card = store.data.tasks.merged;
  assert.equal(card.stage, "done");
  assert.equal(card.mergeCheck.ok, true);
  assert.equal(card.mergeCheck.commit, candidate);
  assert.equal(card.mergeCheck.remoteTip, remoteTip);
  assert.equal(card.blockedReason, undefined);
  assert.match(card.note, /^남은 수동 단계 · 기본 체크아웃 갱신.*후속 명령.*서비스 재시작/);
  assert.match(store.data.tasks.open.autoCheck.reason, /아직 origin\/develop에 없어요/);
  assert.equal(store.data.tasks.held.autoCheck, undefined);
  for (const id of ["open", "impl", "abbreviated", "held"]) {
    assert.equal(store.data.tasks[id].stage, "blocked");
    assert.equal(store.data.tasks[id].blockedReason, blocked().blockedReason);
  }
  assert.equal(g("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(path.join(dir, "a.txt"), "utf8"), "uncommitted edit\n");
  const note = "기본 체크아웃에 커밋되지 않은 변경이 있어요.";
  const updated = await hub.setTask(null, { id: card.id, note });
  assert.equal(updated.stage, "done");
  assert.equal(updated.note, note);
  assert.equal(updated.mergeCheck.remoteTip, remoteTip);

  store.data.tasks.manual = task("manual", { commit: candidate });
  const pending = "남은 수동 단계 · 기본 체크아웃 갱신, 빌드, 서비스 재시작 필요 여부 확인.";
  const manual = await hub.setTask(null, { id: "manual", stage: "done", commit: candidate, note: pending });
  assert.equal(manual.stage, "done");
  assert.equal(manual.mergeCheck.remoteTip, remoteTip);
  assert.equal(manual.note, pending);
  assert.equal(g("rev-parse", "HEAD"), head);
});

test("automatic merge closure records an already-current default checkout", async () => {
  const { dir, g } = scratchRepo();
  const remote = tmp("drawing-autoclose-remote-");
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "origin", remote);
  const { hub, store } = await makeHub(dir);
  const commit = g("rev-parse", "feat/905-done");
  store.data.tasks = { current: task("current", { commit }) };

  assert.deepEqual(await hub.autoCloseTasks(), ["current"]);
  assert.match(store.data.tasks.current.note, /^남은 수동 단계 · 기본 체크아웃은 이미 최신이에요/);
});

test("a blocked merger with only local ancestry stays blocked", async () => {
  const { dir, g } = scratchRepo();
  const { hub, store } = await makeHub(dir);
  const commit = g("rev-parse", "feat/905-done");
  store.data.tasks = { local: task("local", { commit, stage: "blocked",
    stages: [{ stage: "merge", at: 0 }, { stage: "blocked", at: 1 }] }) };

  assert.deepEqual(await hub.autoCloseTasks(), []);
  assert.equal(store.data.tasks.local.stage, "blocked");
  assert.match(store.data.tasks.local.autoCheck.reason, /원격 origin\/develop에서 커밋을 확인하지 못했어요/);
});

for (const available of [true, false]) {
  test(`unverified candidate stays open when origin/develop is ${available ? "behind stale refs" : "unavailable"}`, async () => {
    const { dir, head, g } = scratchRepo();
    const remote = tmp("drawing-autoclose-remote-");
    if (available) {
      g("init", "-q", "--bare", remote);
      g("push", "-q", remote, `${head}:refs/heads/develop`);
    }
    g("remote", "add", "origin", remote);
    g("update-ref", "refs/remotes/origin/develop", g("rev-parse", "develop"));
    const candidate = g("rev-parse", "feat/905-done");
    const gh = fakeGh({
      "pr list": [{ number: 990, state: "MERGED", headRefName: "feat/905-done", body: "Closes #905" }],
      "905": { number: 905, state: "CLOSED" },
    });
    const issues = createIssueList({ cwd: dir, env: gh.env });
    const { hub, store } = await makeHub(dir);
    store.data.tasks = {
      auto: task("auto", { title: "#905 candidate", commit: candidate }),
      branch: task("branch", { commit: "feat/905-done" }),
      manual: task("manual", { title: "#905 candidate", commit: candidate, stage: "blocked" }),
    };

    const manual = await hub.setTask(null, { id: "manual", stage: "done" });
    assert.equal(manual.stage, "blocked");
    assert.equal(manual.mergeCheck.ok, false);
    assert.match(manual.mergeCheck.reason, available ? /origin\/develop에 없어요/ : /원격.*확인하지 못했어요/);
    assert.deepEqual(await hub.autoCloseTasks(issues), []);
    for (const id of ["auto", "branch"]) {
      assert.equal(store.data.tasks[id].stage, "merge");
      assert.equal(store.data.tasks[id].mergeCheck, undefined);
    }
  });
}
