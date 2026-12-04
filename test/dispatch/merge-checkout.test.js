import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { which } from "../../server/dispatch/cli.js";

const script = fileURLToPath(new URL("../../server/dispatch/merge-checkout.js", import.meta.url));

function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "dispatch-merge-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trimEnd();
  const file = name => path.join(root, name);
  const write = (name, contents) => writeFileSync(file(name), contents);
  const read = name => readFileSync(file(name), "utf8");
  const head = () => git("rev-parse", "HEAD");
  git("init", "-qb", "develop");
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
function interceptGit(file, command, before, expectedStatus) {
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
  const attempt = spawnSync(git, ["switch", "-q", "other"], { env });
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
  const env = interceptGit(file, "merge", true, 128);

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
