import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pushGuardEnv } from "../../server/dispatch/push-guard.js";

const script = fileURLToPath(new URL("../../server/dispatch/push-guard.js", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-push-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-qb", "develop");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init");
  const state = join(root, "state.json");
  const configure = allowedPushBranches => writeFileSync(state, JSON.stringify({ settings: { team: { allowedPushBranches } } }));
  return { root, state, git, configure };
}

test("push guard only accepts exact destination heads and refuses deletes and tags", t => {
  const { root, state, git, configure } = fixture(t);
  const sha = git("rev-parse", "HEAD");
  configure(["develop", "release/stable"]);
  const push = (ref, oid = sha, cwd = root) => spawnSync(process.execPath, [script], {
    cwd, env: { ...process.env, DISPATCH_PUSH_ROOT: root, DISPATCH_PUSH_STATE: state },
    input: `HEAD ${oid} ${ref} ${"0".repeat(40)}\n`, encoding: "utf8",
  });
  assert.equal(push("refs/heads/develop").status, 0);
  assert.equal(push("refs/heads/release/stable").status, 0);
  for (const ref of ["refs/tags/develop", "refs/heads/release/stable-next", "refs/heads/Develop", "refs/heads/feat/work"]) {
    const r = push(ref);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /태그와 삭제는 차단/);
  }
  assert.equal(push("refs/heads/develop", "0".repeat(40)).status, 1);
  const other = fixture(t);
  assert.equal(push("refs/heads/feat/work", sha, other.root).status, 0);
  const worktree = join(root, "worktree");
  git("worktree", "add", "-qb", "feat/work", worktree);
  assert.equal(push("refs/heads/feat/work", sha, worktree).status, 1);
  configure([]);
  assert.equal(push("refs/tags/develop").status, 0);
});

test("push guard appends Git configuration and keeps inherited options", t => {
  const { root, state } = fixture(t);
  const env = pushGuardEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "custom" }, root, state);
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_VALUE_0, "custom");
  assert.equal(env.GIT_CONFIG_VALUE_1, "pre-push");
  assert.match(env.GIT_CONFIG_VALUE_2, /push-guard\.js/);
});

test("Git 2.54+ invokes the dispatch hook alongside the configured hooks directory", t => {
  const { root, state, git, configure } = fixture(t);
  const [, major, minor] = /git version (\d+)\.(\d+)/.exec(git("--version"));
  if (Number(major) === 2 && Number(minor) < 54) return t.skip("Git configured hooks require 2.54+");
  const remote = join(root, "remote.git");
  git("init", "-q", "--bare", remote);
  git("config", "core.hooksPath", "custom-hooks");
  git("config", "push.followTags", "false");
  const hooks = join(root, "custom-hooks");
  execFileSync("git", ["-C", root, "init", "-q", hooks]);
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\ncat >/dev/null\necho existing-pre-push >&2\n", { mode: 0o755 });
  const env = pushGuardEnv(process.env, root, state);
  const push = (...args) => spawnSync("git", ["-C", root, "push", remote, ...args], { env, encoding: "utf8" });

  configure(["develop"]);
  const allowed = push("HEAD:refs/heads/develop");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stderr, /existing-pre-push/);
  assert.equal(push("HEAD:refs/heads/work").status, 1);
  assert.equal(push("HEAD:refs/tags/develop").status, 1);
  assert.equal(push(":refs/heads/develop").status, 1);
  configure([]);
  const legacy = push("HEAD:refs/heads/work", "HEAD:refs/tags/develop");
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stderr, /existing-pre-push/);
});
