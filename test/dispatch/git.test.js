// Run with: node --test server/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { branchStatus, diff, integrationBranch, prepareWorkdir, verifyMerged } from "../../server/dispatch/git.js";

function scratchRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "dispatch-merge-"));
  const g = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "Test"); g("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(dir, "a.txt"), "a\n"); g("add", "."); g("commit", "-qm", "init");
  g("branch", "develop");
  g("checkout", "-qb", "feat/x");
  writeFileSync(path.join(dir, "b.txt"), "b\n"); g("add", "."); g("commit", "-qm", "feat");
  g("checkout", "-q", "develop");
  return { dir, g };
}

test("integration branch prefers develop", async () => {
  const { dir } = scratchRepo();
  try { assert.equal(await integrationBranch(dir), "develop"); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a worktree starts from the selected integration target, independently of project HEAD", async t => {
  const { dir, g } = scratchRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startPoint = g("rev-parse", "refs/heads/feat/x");
  const workdir = await prepareWorkdir(dir, "local-target", true, { startPoint, shareDeps: false });
  assert.equal(workdir.worktree, true);
  assert.notEqual(g("rev-parse", "HEAD"), startPoint);
  assert.equal(g("rev-parse", "refs/heads/dispatch/local-target"), startPoint);
});

test("unmerged commit fails, merged one passes", async () => {
  const { dir, g } = scratchRepo();
  try {
    const tip = g("rev-parse", "feat/x");
    let r = await verifyMerged(dir, "feat/x");
    assert.equal(r.ok, false);
    assert.equal(r.commit, tip);
    assert.equal(r.base, "develop");
    assert.match(r.reason, /develop에 없어요/);
    g("merge", "-q", "--no-ff", "-m", "merge", "feat/x");
    r = await verifyMerged(dir, tip.slice(0, 7));
    assert.deepEqual({ ok: r.ok, commit: r.commit, reason: r.reason }, { ok: true, commit: tip, reason: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unknown or option-like refs fail without running them", async () => {
  const { dir } = scratchRepo();
  try {
    assert.equal((await verifyMerged(dir, "nope")).ok, false);
    assert.equal((await verifyMerged(dir, "--all")).ok, false);
    assert.equal((await verifyMerged(dir, "")).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("merge proof resolves the branch and full SHA independently of same-name tags", async t => {
  const { dir, g } = scratchRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tip = g("rev-parse", "refs/heads/feat/x");
  const merged = g("rev-parse", "refs/heads/develop");
  g("tag", "feat/x", merged);
  g("tag", tip, merged);
  for (const candidate of ["feat/x", "refs/heads/feat/x", tip]) {
    const proof = await verifyMerged(dir, candidate);
    assert.equal(proof.commit, tip);
    assert.equal(proof.ok, false);
  }
  g("branch", "-D", "feat/x");
  assert.equal((await verifyMerged(dir, "feat/x")).ok, false);
});

test("verifyMerged uses the integration branch when a same-name tag points to unmerged work", async t => {
  const { dir, g } = scratchRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  g("tag", "develop", "feat/x");

  const proof = await verifyMerged(dir, "feat/x");
  assert.equal(proof.ok, false);
  assert.equal(proof.base, "develop");
  g("merge", "-q", "--ff-only", "feat/x");
  assert.equal((await verifyMerged(dir, "feat/x")).ok, true);
});

test("verifyMerged accepts HEAD and remote-tracking candidates alongside local branches and SHAs", async t => {
  const { dir, g } = scratchRepo();
  const remote = mkdtempSync(path.join(tmpdir(), "dispatch-merge-remote-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); });
  const tip = g("rev-parse", "refs/heads/develop");
  g("clone", "-q", "--bare", dir, remote);
  g("push", "-q", remote, `${tip}:refs/heads/merged`);
  g("remote", "add", "origin", remote);
  g("update-ref", "refs/remotes/origin/merged", tip);
  g("tag", "origin/merged", "feat/x");
  for (const candidate of ["HEAD", "origin/merged", "refs/remotes/origin/merged"]) {
    const proof = await verifyMerged(dir, candidate);
    assert.deepEqual([proof.ok, proof.commit, proof.base, proof.remoteTip, proof.localSync, proof.reason],
      [true, tip, "develop", tip, "current", null]);
  }
});

for (const base of ["develop", "origin/develop"]) {
  test(`branchStatus uses the ${base} branch when a same-name tag points to unmerged work`, async t => {
    const { dir, g } = scratchRepo();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fullRef = base === "develop" ? "refs/heads/develop" : "refs/remotes/origin/develop";
    const tip = g("rev-parse", "refs/heads/feat/x");
    g("update-ref", fullRef, g("rev-parse", "refs/heads/develop"));
    g("tag", base, tip);

    for (const ref of [base, fullRef]) {
      const row = await branchStatus(dir, "feat/x", ref);
      assert.deepEqual([row.ahead, row.behind, row.state], [1, 0, "open"]);
    }
    g("update-ref", fullRef, tip);
    assert.equal((await branchStatus(dir, "feat/x", base)).state, "merged");
  });
}

test("branchStatus: ahead/behind, last commit time and merge state", async () => {
  const { dir, g } = scratchRepo();
  try {
    // develop gets one commit of its own, so feat/x is 1 ahead and 1 behind.
    writeFileSync(path.join(dir, "c.txt"), "c\n"); g("add", "."); g("commit", "-qm", "dev");
    let r = await branchStatus(dir, "feat/x", "develop");
    assert.deepEqual({ ahead: r.ahead, behind: r.behind, state: r.state }, { ahead: 1, behind: 1, state: "open" });
    assert.ok(r.lastAt > Date.now() - 60_000);
    g("merge", "-q", "--no-ff", "-m", "merge", "feat/x");
    r = await branchStatus(dir, "feat/x", "develop");
    assert.deepEqual({ ahead: r.ahead, behind: r.behind, state: r.state }, { ahead: 0, behind: 2, state: "merged" });
    g("branch", "fresh", "develop");
    r = await branchStatus(dir, "fresh", "develop");
    assert.deepEqual({ ahead: r.ahead, behind: r.behind, state: r.state }, { ahead: 0, behind: 0, state: "empty" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diff leaves Dispatch's run files out but keeps documents in .dispatch (#906)", async () => {
  const { dir } = scratchRepo();
  try {
    mkdirSync(path.join(dir, ".dispatch", "Web"), { recursive: true });
    writeFileSync(path.join(dir, ".dispatch", "drawing.lock"), "1");
    writeFileSync(path.join(dir, ".dispatch", "state.json"), "{}");
    writeFileSync(path.join(dir, ".dispatch", "server.port"), "4000");
    writeFileSync(path.join(dir, ".dispatch", "Web", "doc.dpx.json"), "{}");
    writeFileSync(path.join(dir, "new.txt"), "work\n");
    const d = await diff(dir);
    assert.deepEqual([...d.untracked].sort(), [".dispatch/Web/doc.dpx.json", "new.txt"]);
    assert.equal(d.files, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diff leaves saved chat history (.dispatch/chat/) out but keeps look-alike names (#968)", async () => {
  const { dir } = scratchRepo();
  try {
    mkdirSync(path.join(dir, ".dispatch", "chat", "s1"), { recursive: true });
    mkdirSync(path.join(dir, ".dispatch", "chats"), { recursive: true });
    writeFileSync(path.join(dir, ".dispatch", "chat", "s1", "log.json"), "[]");
    writeFileSync(path.join(dir, ".dispatch", "chats", "notes.dpx.json"), "{}");
    writeFileSync(path.join(dir, ".dispatch", "chat.dpx.json"), "{}");
    const d = await diff(dir);
    assert.deepEqual([...d.untracked].sort(), [".dispatch/chat.dpx.json", ".dispatch/chats/notes.dpx.json"]);
    assert.equal(d.files, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("remote proof fetches a missing tip without changing refs, FETCH_HEAD or the checkout", async t => {
  const { dir, g } = scratchRepo();
  const writer = mkdtempSync(path.join(tmpdir(), "dispatch-merge-remote-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(writer, { recursive: true, force: true }); });
  const writeGit = (...a) => execFileSync("git", ["-C", writer, ...a], { encoding: "utf8" }).trim();
  const localTip = g("rev-parse", "HEAD");
  g("clone", "-q", "--no-local", dir, writer);
  writeGit("config", "user.name", "Test");
  writeGit("config", "user.email", "test@example.invalid");
  writeGit("merge", "-q", "--no-ff", "-m", "merge", "origin/feat/x");
  const remoteTip = writeGit("rev-parse", "HEAD");
  g("remote", "add", "origin", writer);
  g("update-ref", "refs/remotes/origin/develop", localTip);
  const before = g("show-ref");
  const fetchHead = path.join(dir, ".git", "FETCH_HEAD");
  assert.equal(existsSync(fetchHead), false);

  const proof = await verifyMerged(dir, remoteTip);
  assert.deepEqual(proof, {
    ok: true, commit: remoteTip, base: "develop", remoteTip, localSync: "behind", reason: null,
  });
  assert.equal(g("show-ref"), before);
  assert.equal(g("rev-parse", "HEAD"), localTip);
  assert.equal(existsSync(fetchHead), false);
  assert.equal(readFileSync(path.join(dir, "a.txt"), "utf8"), "a\n");
  assert.equal(existsSync(path.join(dir, "b.txt")), false);

  // Ref mismatch is reported even when the candidate itself is already on the remote.
  g("commit", "--allow-empty", "-qm", "local work");
  const divergence = await verifyMerged(dir, "feat/x");
  assert.deepEqual([divergence.ok, divergence.localSync], [true, "diverged"]);
  g("switch", "-q", "main");
  g("branch", "-D", "develop");
  const withoutLocalDevelop = await verifyMerged(dir, remoteTip);
  assert.deepEqual([withoutLocalDevelop.ok, withoutLocalDevelop.base, withoutLocalDevelop.localSync],
    [true, "develop", "missing"]);
});

test("remote proof separates the local branch being ahead from the candidate being integrated", async t => {
  const { dir, g } = scratchRepo();
  const remote = mkdtempSync(path.join(tmpdir(), "dispatch-merge-remote-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); });
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "origin", remote);
  const remoteTip = g("rev-parse", "develop");
  g("merge", "-q", "--ff-only", "feat/x");

  const integrated = await verifyMerged(dir, remoteTip);
  const localOnly = await verifyMerged(dir, "feat/x");
  assert.deepEqual([integrated.ok, integrated.localSync], [true, "ahead"]);
  assert.deepEqual([localOnly.ok, localOnly.localSync], [false, "ahead"]);
});

test("allowlisted proof checks the selected remote's push URLs", async t => {
  const { dir, g } = scratchRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetchRepo = path.join(dir, "fetch.git");
  const pushRepo = path.join(dir, "push.git");
  const mirror = path.join(dir, "mirror.git");
  const base = "release/stable";
  const ref = `refs/heads/${base}`;
  const sha = g("rev-parse", "feat/x");
  g("branch", base, "develop");
  g("clone", "-q", "--bare", dir, pushRepo);
  g("clone", "-q", "--bare", dir, mirror);
  g("branch", "-f", base, sha);
  g("clone", "-q", "--bare", dir, fetchRepo);

  g("remote", "add", "origin", fetchRepo);
  g("remote", "add", "release", fetchRepo);
  g("remote", "set-url", "--add", "--push", "release", pushRepo);
  g("remote", "set-url", "--add", "--push", "release", mirror);
  g("config", "branch.release/stable.pushRemote", "release");

  const options = { localIntegration: true, integrationTarget: base, allowedPushBranches: [base] };
  const before = await verifyMerged(dir, sha, options);
  assert.equal(before.ok, false);
  assert.match(before.reason, /release\/release\/stable/);
  g("push", "-q", pushRepo, `${ref}:${ref}`);
  assert.equal((await verifyMerged(dir, sha, options)).ok, false);
  g("push", "-q", "release", `${ref}:${ref}`);
  const after = await verifyMerged(dir, sha, options);
  assert.deepEqual([after.ok, after.commit, after.base, after.remoteTip], [true, sha, base, sha]);
});

test("allowlisted proof checks the sole remote without a configured push remote", async t => {
  const { dir, g } = scratchRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = "release/stable";
  const ref = `refs/heads/${base}`;
  const remote = path.join(dir, "release.git");
  g("switch", "-q", "--no-track", "-c", base);
  const remoteTip = g("rev-parse", "HEAD");
  g("clone", "-q", "--bare", dir, remote);
  g("remote", "add", "release", remote);
  g("merge", "-q", "--ff-only", "feat/x");
  const sha = g("rev-parse", "HEAD");
  const options = { localIntegration: true, integrationTarget: base, allowedPushBranches: [base] };

  const before = await verifyMerged(dir, sha, options);
  assert.deepEqual([before.ok, before.remote, before.remoteTip], [false, "release", remoteTip]);
  g("push", "-q", "release", `${ref}:${ref}`);
  const after = await verifyMerged(dir, sha, options);
  assert.deepEqual(after, { ok: true, commit: sha, base, remoteTip: sha, remote: "release", reason: null });
});
