import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { which } from "../../server/dispatch/cli.js";

const script = fileURLToPath(new URL("../../server/dispatch/merge-checkout.js", import.meta.url));

function setup(t, initOptions = []) {
  const root = mkdtempSync(path.join(tmpdir(), "dispatch-merge-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trimEnd();
  const file = name => path.join(root, name);
  const write = (name, contents) => writeFileSync(file(name), contents);
  const read = name => readFileSync(file(name), "utf8");
  const head = () => git("rev-parse", "HEAD");
  git("init", "-qb", "develop", ...initOptions);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  write("tracked", "base\n");
  write(".gitignore", "/artifact\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = head();
  git("switch", "-qc", "next");
  write("tracked", "merged\n");
  write(".gitignore", "");
  write("artifact", "remote artifact\n");
  git("add", ".");
  git("commit", "-qm", "next");
  const tip = head();
  git("switch", "-q", "develop");
  const sync = (checkout = root, env = process.env) => {
    const run = spawnSync(process.execPath, [script, checkout, tip], { encoding: "utf8", env });
    assert.equal(run.stderr, "");
    const result = JSON.parse(run.stdout);
    assert.equal(run.status, result.ok ? 0 : 1);
    return result;
  };
  return { git, write, read, head, base, tip, sync, file };
}

test("the merger fast-forwards to the verified SHA even with a stale tracking ref, and can retry", t => {
  const { git, head, base, tip, read, sync } = setup(t);
  git("update-ref", "refs/remotes/origin/develop", base);
  git("config", "branch.develop.mergeOptions", "--squash");
  assert.deepEqual(sync(), { ok: true, commit: tip });
  assert.equal(head(), tip);
  assert.equal(read("tracked"), "merged\n");
  assert.deepEqual(sync(), { ok: true, commit: tip });
});

for (const kind of ["unstaged", "staged", "untracked"]) {
  test(`the merger preserves ${kind} changes without autostash`, t => {
    const { git, head, base, write, read, sync } = setup(t);
    const name = kind === "untracked" ? "local" : "tracked";
    git("config", "merge.autostash", "true");
    write(name, "local\n");
    if (kind === "staged") git("add", name);
    const status = git("status", "--porcelain");
    assert.deepEqual(sync(), { ok: false, reason: "기본 체크아웃에 커밋되지 않은 변경이 있어요." });
    assert.equal(head(), base);
    assert.equal(read(name), "local\n");
    assert.equal(git("status", "--porcelain"), status);
    assert.equal(git("stash", "list"), "");
  });
}

test("the merger leaves a divergent or non-develop checkout alone", t => {
  const { git, head, base, write, read, sync } = setup(t);
  git("switch", "-qc", "other");
  assert.match(sync().reason, /develop 브랜치에 있지 않아요/);
  assert.equal(head(), base);
  git("switch", "-q", "develop");
  write("tracked", "local commit\n");
  git("add", "tracked");
  git("commit", "-qm", "local commit");
  const local = head();
  assert.match(sync().reason, /fast-forward할 수 없어요/);
  assert.equal(head(), local);
  assert.equal(read("tracked"), "local commit\n");
});

test("a Git fast-forward failure leaves the ignored file and the current commit in place", t => {
  const { git, head, base, write, read, sync } = setup(t);
  write("artifact", "local ignored artifact\n");
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(sync(), { ok: false, reason: "기본 체크아웃의 fast-forward가 실패했어요." });
  assert.equal(head(), base);
  assert.equal(read("artifact"), "local ignored artifact\n");
  assert.equal(read("tracked"), "base\n");
});

// Schedule the other checkout at a specific Git command without changing the helper.
function interceptGit(file, command, before, expectedStatus, switchArgs = ["switch", "-q", "other"]) {
  const bin = file(".git/test-bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "git"), `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const git = ${JSON.stringify(which("git"))};
const args = process.argv.slice(2);
const intercepted = args.includes(${JSON.stringify(command)});
function switchBranch() {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  const attempt = spawnSync(git, ${JSON.stringify(switchArgs)}, { env });
  writeFileSync(${JSON.stringify(file(".git/switch-exit"))}, String(attempt.status));
  writeFileSync(${JSON.stringify(file(".git/switch-stderr"))}, attempt.stderr);
  if (attempt.status !== ${expectedStatus}) process.exit(1);
}
if (intercepted && ${before}) switchBranch();
const result = spawnSync(git, args, { stdio: "inherit" });
if (intercepted && !${before} && result.status === 0) switchBranch();
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  return { ...process.env, PATH: [bin, process.env.PATH].join(path.delimiter) };
}

test("the merger preserves the other branch and checkout after a switch during ancestry verification", t => {
  const { git, head, base, read, sync, file } = setup(t);
  git("branch", "other", base);
  const env = interceptGit(file, "merge-base", false, 0);

  assert.equal(sync(undefined, env).ok, false);
  assert.equal(read(".git/switch-exit"), "0");
  assert.equal(git("branch", "--show-current"), "other");
  assert.equal(head(), base);
  assert.equal(git("rev-parse", "develop"), base);
  assert.equal(read("tracked"), "base\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("a switch cannot change the index or checkout during the protected fast-forward", t => {
  const { git, base, tip, read, sync, file } = setup(t);
  git("branch", "other", base);
  const env = interceptGit(file, "read-tree", true, 128);

  assert.deepEqual(sync(undefined, env), { ok: true, commit: tip });
  assert.equal(read(".git/switch-exit"), "128");
  assert.match(read(".git/switch-stderr"), /index\.lock/);
  assert.equal(git("branch", "--show-current"), "develop");
  assert.equal(git("rev-parse", "develop"), tip);
  assert.equal(git("rev-parse", "other"), base);
  assert.equal(read("tracked"), "merged\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("the merger refuses a linked worktree", t => {
  const { git, head, base, sync, file } = setup(t);
  const linked = file("linked");
  git("worktree", "add", "-q", "--detach", linked, base);
  assert.match(sync(linked).reason, /프로젝트 기본 체크아웃을 확인하지 못했어요/);
  assert.equal(head(), base);
});

test("split-index checkouts keep a readable index after the fast-forward", t => {
  const { git, head, tip, sync, read } = setup(t);
  git("config", "core.splitIndex", "true");
  git("update-index", "--split-index");

  assert.deepEqual(sync(), { ok: true, commit: tip });
  assert.equal(head(), tip);
  assert.equal(read("tracked"), "merged\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("a read-only branch reflog leaves HEAD, the index and the worktree untouched", { skip: process.platform === "win32" }, t => {
  const { git, head, base, sync, read, file } = setup(t);
  const reflog = file(".git/logs/refs/heads/develop");
  const originalHeadLog = read(".git/logs/HEAD");
  chmodSync(reflog, 0o444);
  try {
    accessSync(reflog, constants.W_OK);
    return t.skip("process can write a read-only reflog");
  } catch (error) {
    assert.equal(error.code, "EACCES");
  }

  assert.equal(sync().ok, false);
  assert.equal(head(), base);
  assert.equal(read(".git/logs/HEAD"), originalHeadLog);
  assert.equal(read("tracked"), "base\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("a ref hook that would switch HEAD leaves local sync pending", { skip: process.platform === "win32" }, t => {
  const { git, head, base, sync, read, file } = setup(t);
  git("branch", "other", base);
  const hooks = file(".git/test-hooks");
  mkdirSync(hooks);
  git("config", "core.hooksPath", ".git/test-hooks");
  writeFileSync(path.join(hooks, "reference-transaction"), `#!/bin/sh
if [ "$1" = committed ]; then
  git -c core.hooksPath=/dev/null symbolic-ref HEAD refs/heads/other
fi
`, { mode: 0o755 });

  assert.equal(sync().ok, false);
  assert.equal(head(), base);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/develop");
  assert.equal(git("rev-parse", "develop"), base);
  assert.equal(read("tracked"), "base\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("a late HEAD switch to the original commit leaves a clean checkout and no sync success", t => {
  const { git, head, base, tip, sync, read, file } = setup(t);
  git("branch", "other", base);
  const env = interceptGit(file, "update-ref", false, 0, ["symbolic-ref", "HEAD", "refs/heads/other"]);

  assert.equal(sync(undefined, env).ok, false);
  assert.equal(read(".git/switch-exit"), "0");
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/other");
  assert.equal(git("rev-parse", "develop"), tip);
  assert.equal(head(), base);
  assert.equal(read("tracked"), "base\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("repository signature requirements leave an unsigned tip pending", t => {
  const { git, head, base, sync, read } = setup(t);
  git("config", "branch.develop.mergeOptions", "--verify-signatures");
  assert.equal(sync().ok, false);
  assert.equal(head(), base);
  assert.equal(read("tracked"), "base\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("reftable checkouts fast-forward with a consistent index", t => {
  const probe = spawnSync("git", ["init", "-h"], { encoding: "utf8" });
  if (!probe.stdout.includes("--ref-format")) return t.skip("Git lacks reftable support");
  const { git, head, tip, sync, read } = setup(t, ["--ref-format=reftable"]);

  assert.deepEqual(sync(), { ok: true, commit: tip });
  assert.equal(head(), tip);
  assert.equal(read("tracked"), "merged\n");
  assert.equal(git("status", "--porcelain"), "");
});
