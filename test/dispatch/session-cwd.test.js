import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApp } from "../../server/app.js";
import { setup } from "../../server/dispatch/index.js";
import { fakeCliBin, fakeSpawner, until } from "../fixtures/fake-cli/index.mjs";

const MODEL = "gemini-3.8-flash-low";
const CWD_ERROR = "세션 작업 폴더를 찾을 수 없어요";
const CLI_ERROR = "CLI를 찾을 수 없어요";
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

async function fixture(t, { legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-session-cwd-"));
  const fake = fakeCliBin();
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir);
  git(root, "init", "-q", "-b", "develop");
  git(root, "config", "user.name", "scratch");
  git(root, "config", "user.email", "scratch@example.invalid");
  writeFileSync(join(root, "tracked"), "base\n");
  git(root, "add", "tracked");
  git(root, "commit", "-qm", "base");
  if (legacy) mkdirSync(join(root, ".dispatch", "wt"), { recursive: true });

  const spawnErrors = [];
  const spawnFake = fakeSpawner(fake);
  const up = { installed: true, connected: true, busy: false, url: null, error: null };
  const down = { ...up, installed: false, connected: false };
  const deps = {
    limitsFile: join(root, "limits.json"),
    providerStatus: async () => ({ claude: down, openai: down, gemini: up }),
    codexModels: async () => [],
    cancelLogin() {},
    prStatus: async () => ({}),
    issues: async () => ({}),
    spawnCli(bin, args, opts) {
      assert.equal(bin, "agy");
      const child = spawnFake(bin, args, opts);
      child.on("error", error => spawnErrors.push([error.code, error.syscall]));
      return child;
    },
  };
  let app, d;
  const stop = async () => {
    if (!app) return;
    await app.close();
    app = null;
  };
  t.after(async () => {
    await stop();
    fake.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async () => {
    app = await createApp({ workspaceDir }, { moduleList: [{ name: "dispatch", setup: ctx => setup(ctx, deps) }] });
    await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
    d = app.ctx.modules.dispatch;
    d.store.data.settings.osNotifications = false;
    d.setEnabled("gemini", true);
    await d.refreshProviders();
  };
  await start();
  const request = async (method, route, body) => {
    const port = app.server.address().port;
    assert.ok(![4000, 4330].includes(port));
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
      method, headers: { "content-type": "application/json", "x-dispatch": "1" },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const idle = id => d.hub.get(id).status === "idle" && !d.hub.rt(id).proc;
  const create = async () => {
    const { sessions: [s] } = await request("POST", "sessions", {
      items: [{ role: "impl", task: "scratch", model: MODEL, perm: "plan" }], worktree: true,
    });
    await until(() => idle(s.id));
    assert.equal(s.worktree, true);
    return s;
  };
  return {
    root, fake, spawnErrors, start, stop, create, idle,
    module: () => d,
    saved: id => JSON.parse(readFileSync(d.store.file, "utf8")).sessions[id],
    send: id => request("POST", `sessions/${id}/message`, { text: "resume" }),
    state: async id => (await request("GET", "state")).sessions.find(s => s.id === id),
    failed: id => until(() => d.hub.get(id).status === "error" && d.hub.get(id)),
  };
}

test("missing session cwd is distinct from a missing CLI executable", async t => {
  const f = await fixture(t);
  const missing = await f.create();
  const cli = await f.create();
  git(f.root, "worktree", "lock", missing.cwd);
  renameSync(missing.cwd, join(f.root, "displaced"));
  await f.send(missing.id);
  const cwdError = (await f.failed(missing.id)).error;
  const cwdSpawnErrors = f.spawnErrors.slice();

  // An executable fake wrapper whose interpreter is missing produces actual spawn ENOENT
  // without weakening the npm test guard or letting a real CLI onto PATH.
  writeFileSync(join(f.fake.dir, "agy"), "#!/nonexistent-dispatch-test-interpreter\n");
  await f.send(cli.id);
  const cliError = (await f.failed(cli.id)).error;
  assert.equal(cliError, CLI_ERROR);
  assert.deepEqual(f.spawnErrors.at(-1), ["ENOENT", "spawn agy"]);
  assert.equal(cwdError, CWD_ERROR);
  assert.deepEqual(cwdSpawnErrors, [], "a missing cwd is caught before trying to spawn");
  assert.equal(existsSync(missing.cwd), false);
  assert.equal(f.fake.calls().length, 2);
});

test("resume restores the registered worktree on the original branch and SHA", async t => {
  const f = await fixture(t, { legacy: true });
  const s = await f.create();
  writeFileSync(join(s.cwd, "session.txt"), "session commit\n");
  git(s.cwd, "add", "session.txt");
  git(s.cwd, "commit", "-qm", "session work");
  const sha = git(s.cwd, "rev-parse", "HEAD");
  assert.notEqual(sha, git(f.root, "rev-parse", "develop"));
  writeFileSync(join(s.cwd, "tracked"), "staged work\n");
  git(s.cwd, "add", "tracked");
  const displaced = join(f.root, "displaced");
  renameSync(s.cwd, displaced);
  const add = spawnSync("git", ["-C", f.root, "worktree", "add", s.cwd, s.branch], { encoding: "utf8" });
  assert.equal(add.status, 128);
  assert.match(add.stderr, /registered worktree/);

  await f.send(s.id);
  await until(() => f.fake.calls().length === 2 || f.module().hub.get(s.id).status === "error");
  assert.equal(f.fake.calls().length, 2, "the resumed turn must start in the restored cwd");
  await until(() => f.idle(s.id));
  const resumed = f.fake.calls().at(-1);
  assert.equal(resumed.cwd, s.cwd);
  assert.ok(resumed.args.includes("--conversation"));
  assert.equal(git(s.cwd, "branch", "--show-current"), s.branch);
  assert.equal(git(s.cwd, "rev-parse", "HEAD"), sha);
  assert.equal(git(s.cwd, "diff", "--cached", "--name-only"), "tracked");
  assert.equal(readFileSync(join(s.cwd, "tracked"), "utf8"), "staged work\n");
  assert.equal(readFileSync(join(s.cwd, "session.txt"), "utf8"), "session commit\n");
  assert.equal(readFileSync(join(displaced, "session.txt"), "utf8"), "session commit\n");
  assert.equal((await f.state(s.id)).error, null);
});

test("external Git restoration clears the persisted failure without sending another message", async t => {
  const f = await fixture(t);
  const s = await f.create();
  git(s.cwd, "switch", "-qc", "fix/session-work");
  writeFileSync(join(s.cwd, "tracked"), "externally restored staged work\n");
  git(s.cwd, "add", "tracked");
  git(f.root, "worktree", "lock", s.cwd);
  renameSync(s.cwd, join(f.root, "displaced"));
  await f.send(s.id);
  await f.failed(s.id);
  await f.stop();
  assert.equal(f.saved(s.id).status, "error");
  await f.start();
  assert.equal((await f.state(s.id)).state, "failed");

  const events = [];
  f.module().hub.on("session", value => {
    if (value.id === s.id) events.push(value);
  });
  git(f.root, "worktree", "unlock", s.cwd);
  renameSync(join(f.root, "displaced"), s.cwd);
  assert.equal(git(s.cwd, "branch", "--show-current"), "fix/session-work");
  await until(() => events.some(value => value.state === "resting"), 6_000).catch(() => {});
  const state = await f.state(s.id);
  assert.equal(state.state, "resting");
  assert.equal(state.error, null);
  assert.ok(events.some(value => value.state === "resting"));
  assert.equal(git(s.cwd, "diff", "--cached", "--name-only"), "tracked");
  assert.equal(readFileSync(join(s.cwd, "tracked"), "utf8"), "externally restored staged work\n");
  await f.module().store.flush();
  assert.equal(f.saved(s.id).status, "idle");
  assert.equal(f.fake.calls().length, 1);
});

test("resume leaves a detached registration and an occupied cwd alone", async t => {
  const f = await fixture(t);
  const s = await f.create();
  git(s.cwd, "switch", "--detach");
  renameSync(s.cwd, join(f.root, "displaced"));
  await f.send(s.id);
  assert.equal((await f.failed(s.id)).error, CWD_ERROR);
  assert.equal(existsSync(s.cwd), false);

  git(f.root, "worktree", "add", "--force", s.cwd, s.branch);
  renameSync(s.cwd, join(f.root, "restored-elsewhere"));
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel"), "keep\n");
  symlinkSync(outside, s.cwd, "dir");
  await f.send(s.id);
  await until(() => !f.module().hub.rt(s.id).cwdRecovery);
  assert.equal((await f.state(s.id)).error, CWD_ERROR);
  assert.equal(readFileSync(join(s.cwd, "sentinel"), "utf8"), "keep\n");

  rmSync(s.cwd);
  mkdirSync(s.cwd);
  writeFileSync(join(s.cwd, "tracked"), "keep existing work\n");
  await f.send(s.id);
  await until(() => !f.module().hub.rt(s.id).cwdRecovery);
  assert.equal(readFileSync(join(s.cwd, "tracked"), "utf8"), "keep existing work\n");
  assert.equal(existsSync(join(s.cwd, ".git")), false);
  assert.deepEqual(f.fake.calls().map(call => call.cwd), [s.cwd]);
});

test("a resume overlapping an external restoration keeps the newer CLI failure", async t => {
  const f = await fixture(t);
  const s = await f.create();
  git(f.root, "worktree", "lock", s.cwd);
  renameSync(s.cwd, join(f.root, "displaced"));
  await f.send(s.id);
  assert.equal((await f.failed(s.id)).error, CWD_ERROR);
  git(f.root, "worktree", "unlock", s.cwd);

  writeFileSync(join(f.fake.dir, "agy"), "#!/nonexistent-dispatch-test-interpreter\n");
  // send() begins validating the absent path; Git completes its checkout before the
  // recovery's first I/O response reaches the hub.
  f.module().hub.send(s.id, "resume");
  git(f.root, "worktree", "add", "--force", s.cwd, s.branch);
  await until(() => f.spawnErrors.length === 1);
  assert.equal((await f.failed(s.id)).error, CLI_ERROR);
  assert.equal(git(s.cwd, "branch", "--show-current"), s.branch);
  await f.module().store.flush();
  assert.equal(f.saved(s.id).cwdMissing, undefined);
});


test("interrupt cancels a turn waiting on cwd recovery and allows a later resume", async t => {
  const f = await fixture(t);
  const s = await f.create();
  renameSync(s.cwd, join(f.root, "displaced"));
  const { hub } = f.module();
  const runtime = hub.rt(s.id);
  const delivered = new Promise(resolve => hub.send(s.id, "resume", { onDelivery: resolve }));
  assert.ok(runtime.cwdRecovery);
  assert.equal(runtime.proc, null);
  hub.interrupt(s.id);

  assert.equal(await delivered, false);
  assert.equal(runtime.cwdRecovery, false);
  assert.equal(runtime.proc, null);
  assert.equal(f.fake.calls().length, 1);

  await f.send(s.id);
  await until(() => f.fake.calls().length === 2 && f.idle(s.id));
});

test("resume refuses an unmerged index without changing the conflict entries", async t => {
  const f = await fixture(t);
  const s = await f.create();
  git(s.cwd, "switch", "-qc", "scratch-side");
  writeFileSync(join(s.cwd, "tracked"), "side\n");
  git(s.cwd, "commit", "-qam", "side");
  git(s.cwd, "switch", "-q", s.branch);
  writeFileSync(join(s.cwd, "tracked"), "session\n");
  git(s.cwd, "commit", "-qam", "session");
  const merge = spawnSync("git", ["-C", s.cwd, "merge", "scratch-side"], { encoding: "utf8" });
  assert.equal(merge.status, 1);
  const stages = git(s.cwd, "ls-files", "--unmerged");
  assert.equal(stages.split("\n").length, 3);
  const admin = git(s.cwd, "rev-parse", "--absolute-git-dir");
  const index = readFileSync(join(admin, "index"));
  const displaced = join(f.root, "displaced");
  renameSync(s.cwd, displaced);

  await f.send(s.id);
  await until(() => !f.module().hub.rt(s.id).cwdRecovery);
  assert.equal(f.module().hub.get(s.id).error, CWD_ERROR);
  assert.equal(existsSync(s.cwd), false);
  assert.equal(f.fake.calls().length, 1);
  assert.deepEqual(readFileSync(join(admin, "index")), index);

  renameSync(displaced, s.cwd);
  assert.equal(git(s.cwd, "ls-files", "--unmerged"), stages);
});

test("resume preserves a registered switched branch and its staged changes", async t => {
  const f = await fixture(t);
  const s = await f.create();
  git(s.cwd, "switch", "-qc", "fix/session-work");
  writeFileSync(join(s.cwd, "tracked"), "switched commit\n");
  git(s.cwd, "commit", "-qam", "switched commit");
  const sha = git(s.cwd, "rev-parse", "HEAD");
  writeFileSync(join(s.cwd, "tracked"), "switched staged\n");
  git(s.cwd, "add", "tracked");
  renameSync(s.cwd, join(f.root, "displaced"));

  await f.send(s.id);
  await until(() => !f.module().hub.rt(s.id).cwdRecovery);
  assert.equal(f.module().hub.get(s.id).error, null);
  await until(() => f.fake.calls().length === 2 && f.idle(s.id));
  assert.equal(git(s.cwd, "branch", "--show-current"), "fix/session-work");
  assert.equal(git(s.cwd, "rev-parse", "HEAD"), sha);
  assert.equal(git(s.cwd, "diff", "--cached", "--name-only"), "tracked");
  assert.equal(readFileSync(join(s.cwd, "tracked"), "utf8"), "switched staged\n");
});

for (const loss of ["parent directory", "Git registration"]) {
  test(`resume restores a missing worktree after losing its ${loss}`, async t => {
    const f = await fixture(t);
    const s = await f.create();
    writeFileSync(join(s.cwd, "tracked"), "session commit\n");
    git(s.cwd, "commit", "-qam", "session commit");
    const sha = git(s.cwd, "rev-parse", "HEAD");
    renameSync(s.cwd, join(f.root, "displaced"));
    if (loss === "parent directory") rmSync(dirname(s.cwd), { recursive: true });
    else {
      git(f.root, "worktree", "prune", "--expire=now");
      assert.ok(!git(f.root, "worktree", "list", "--porcelain").includes(s.cwd));
    }

    await f.send(s.id);
    await until(() => !f.module().hub.rt(s.id).cwdRecovery);
    assert.equal(f.module().hub.get(s.id).error, null);
    await until(() => f.fake.calls().length === 2 && f.idle(s.id));
    assert.equal(git(s.cwd, "branch", "--show-current"), s.branch);
    assert.equal(git(s.cwd, "rev-parse", "HEAD"), sha);
    assert.equal(readFileSync(join(s.cwd, "tracked"), "utf8"), "session commit\n");
  });
}

test("resume will not recreate a pruned worktree whose branch is in use or gone", async t => {
  const f = await fixture(t);
  const s = await f.create();
  renameSync(s.cwd, join(f.root, "displaced"));
  git(f.root, "worktree", "prune", "--expire=now");
  git(f.root, "switch", "-q", s.branch);

  await f.send(s.id);
  assert.equal((await f.failed(s.id)).error, CWD_ERROR);
  assert.equal(existsSync(s.cwd), false);
  assert.equal(git(f.root, "branch", "--show-current"), s.branch);

  git(f.root, "switch", "-q", "develop");
  git(f.root, "branch", "-d", s.branch);
  await f.send(s.id);
  await until(() => !f.module().hub.rt(s.id).cwdRecovery);
  assert.equal(f.module().hub.get(s.id).error, CWD_ERROR);
  assert.equal(existsSync(s.cwd), false);
  assert.equal(f.fake.calls().length, 1);
});
