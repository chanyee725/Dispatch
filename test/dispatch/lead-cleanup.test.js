import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { which } from "../../server/dispatch/cli.js";
import { Hub } from "../../server/dispatch/hub.js";
import { fakeCliBin, fakeSpawner } from "../fixtures/fake-cli/index.mjs";

function fixture({ automatic = true, status = "idle", card = true, root = "/tmp" } = {}) {
  const lead = { id: "L", canSpawn: true, provider: "openai", status: "idle" };
  const sessions = { L: lead };
  const tasks = card ? { T: { id: "T", lead: "L", title: "#23 Finished work", stage: "done", commit: null, mergeCheck: { ok: true, via: "pr", candidate: null, issue: 23 } } } : {};
  const tickets = {};
  const team = { autoRemoveFinishedLeads: automatic };
  const store = { data: { sessions, tasks, tickets, settings: { team } }, save() {} };
  const spawnCli = mock.fn(() => { throw new Error("Cleanup must not start a CLI"); });
  const hub = new Hub({ root, store, models: [], roles: [], limits: new EventEmitter(), spawnCli });
  lead.status = status;
  const events = [];
  hub.on("leadFinished", e => events.push(e));
  const cleanup = hub.leadCleanup;
  return { hub, lead, tasks, tickets, sessions, cleanup, team, events };
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

test("automatic cleanup gives the lead and finished teammates the full grace period", () => {
  const { hub, lead, sessions, cleanup, events } = fixture();
  sessions.K = { id: "K", parent: lead.id, status: "done" };
  sessions.U = { id: "U", canSpawn: true, status: "idle" };
  const kill = mock.fn();
  hub.rt(lead.id).proc = { kill };
  const remove = mock.method(hub, "remove");
  cleanup.reconcile();

  mock.timers.tick(119_999);
  assert.ok(sessions.L);
  assert.ok(sessions.K);
  assert.deepEqual(events, []);
  mock.timers.tick(1);
  assert.deepEqual(Object.keys(sessions), ["U"]);
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(hub.spawnCli.mock.callCount(), 0);
  assert.deepEqual(remove.mock.calls.map(c => c.arguments), [["K", { keepWorktree: true }], ["L", { keepWorktree: true }]]);
  assert.deepEqual(events, [{ id: "L", reason: "automatic" }]);
});

test("explicit finish works with auto cleanup disabled and waits for the final turn", async () => {
  const { hub, lead, sessions, cleanup, events } = fixture({ automatic: false, status: "running", card: false });
  Object.assign(lead, { provider: "gemini", turns: 0 });
  assert.deepEqual(await cleanup.request(lead.id), { ok: true });
  mock.timers.tick(240_000);
  assert.ok(sessions.L);
  hub.onGemini(lead, { event: "result", result: { status: "OK", response: "Work complete." } });
  mock.timers.tick(119_999);
  assert.ok(sessions.L);
  mock.timers.tick(1);
  assert.deepEqual(events, [{ id: "L", reason: "explicit" }]);
  assert.equal(sessions.L, undefined);
});

test("automatic and repeated explicit finish share one grace timer and one event", async () => {
  const { lead, cleanup, events, team } = fixture();
  cleanup.reconcile();
  mock.timers.tick(60_000);
  assert.deepEqual(await cleanup.request(lead.id), { ok: true });
  assert.deepEqual(await cleanup.request(lead.id), { ok: true });
  team.autoRemoveFinishedLeads = false;
  mock.timers.tick(60_000);
  assert.deepEqual(events, [{ id: "L", reason: "explicit" }]);
  mock.timers.tick(120_000);
  assert.equal(events.length, 1);
});

const blockers = [
  ["user question", "waiting", ({ lead }) => { lead.asksUser = true; }],
  ["permission", "waiting", ({ hub }) => { hub.rt("L").perms.set("permission", {}); }],
  ["queued user message", "waiting", ({ hub }) => { hub.rt("L").leadInbox.push({}); }],
  ["open ticket", "ticket", ({ tickets }) => { tickets.R = { lead: "L", status: "open" }; }],
  ["unfinished card", "board", ({ tasks }) => { tasks.T.stage = "merge"; }],
  ["unverified card", "board", ({ tasks }) => { delete tasks.T.mergeCheck; }],
  ["named branch with a skipped check", "board", ({ tasks }) => {
    tasks.T.commit = "fix/candidate";
    tasks.T.mergeCheck = { ok: null, commit: null, base: null };
  }],
  ["commitless card with invalidated proof", "board", ({ tasks }) => {
    Object.assign(tasks.T, { commit: null, mergeCheck: null });
  }],
  ["proof for a different SHA", "board", ({ tasks }) => {
    Object.assign(tasks.T, { commit: "b".repeat(7), mergeCheck: { ok: true, commit: "a".repeat(40) } });
  }],
  ["issue-linked PR without evidence for the named branch", "board", ({ tasks }) => {
    tasks.T.commit = "fix/candidate";
    Object.assign(tasks.T.mergeCheck, { via: "pr", candidate: tasks.T.commit, issue: 23 });
  }],
  ["closed issue without merge evidence", "board", ({ tasks }) => {
    delete tasks.T.commit;
    tasks.T.mergeCheck = { ok: true, via: "issue", candidate: null, commit: null, base: null };
  }],
  ["active teammate", "team", ({ sessions }) => { sessions.K = { id: "K", parent: "L", status: "idle" }; }],
  ["active descendant behind a stopped teammate", "team", ({ sessions }) => {
    sessions.K = { id: "K", parent: "L", status: "done" };
    sessions.G = { id: "G", parent: "K", status: "running" };
  }],
];

for (const [label, reason, block] of blockers) {
  test(`both finish paths preserve a lead with ${label}`, async () => {
    const f = fixture();
    f.cleanup.reconcile();
    block(f);
    assert.deepEqual(await f.cleanup.request("L"), { ok: false, reason });
    // No hub event: the timeout must read the live state again.
    mock.timers.tick(120_000);
    assert.equal(f.sessions.L, f.lead);
    assert.deepEqual(f.events, []);
  });
}

test("an interrupted turn or a completed turn without a report does not finalize an explicit request", async () => {
  for (const turns of [0, 1]) {
    const { hub, lead, sessions, cleanup, events } = fixture({ status: "running", automatic: false, card: false });
    assert.deepEqual(await cleanup.request("L"), { ok: true });
    hub.touch(lead, { status: "idle", turns });
    mock.timers.tick(120_000);
    assert.ok(sessions.L);
    assert.deepEqual(events, []);
  }
});

test("updating the commit of a closed card revokes its previous merge evidence", async () => {
  const { hub, cleanup, tasks, sessions } = fixture();
  cleanup.reconcile();
  await hub.setTask("L", { id: "T", commit: "fix/pending" });
  assert.equal(tasks.T.mergeCheck, null);
  mock.timers.tick(120_000);
  assert.ok(sessions.L);
  assert.deepEqual(await cleanup.request("L"), { ok: false, reason: "board" });
});

test("shutdown cancels the grace period before any removal", () => {
  const { hub, cleanup, sessions, events } = fixture();
  cleanup.reconcile();
  hub.stopAll();
  mock.timers.tick(120_000);
  assert.ok(sessions.L);
  assert.deepEqual(events, []);
});

test("a new turn during the explicit grace period cancels that request", async () => {
  const { hub, lead, sessions, cleanup, events } = fixture({ automatic: false });
  assert.deepEqual(await cleanup.request("L"), { ok: true });
  mock.timers.tick(60_000);
  hub.touch(lead, { status: "running" });
  hub.touch(lead, { status: "idle" });
  mock.timers.tick(240_000);
  assert.ok(sessions.L);
  assert.deepEqual(events, []);
});

test("a question in the final answer cancels an explicit finish requested in that turn", async () => {
  const { hub, lead, sessions, cleanup, events } = fixture({ status: "running" });
  assert.deepEqual(await cleanup.request("L"), { ok: true });
  Object.assign(lead, { provider: "gemini", turns: 0 });
  hub.onGemini(lead, { event: "result", result: { status: "OK", response: "어느 쪽으로 할까요?" } });
  assert.equal(lead.asksUser, true);
  mock.timers.tick(120_000);
  assert.ok(sessions.L);
  assert.deepEqual(events, []);
});

test("a reopened card ends the old grace period even if the card closes again before expiry", () => {
  const { hub, tasks, sessions, cleanup, events } = fixture();
  cleanup.reconcile();
  mock.timers.tick(90_000);
  tasks.T.stage = "merge";
  hub.emit("tasks", hub.tasks);
  tasks.T.stage = "done";
  hub.emit("tasks", hub.tasks);
  mock.timers.tick(30_000);
  assert.ok(sessions.L);
  mock.timers.tick(90_000);
  assert.deepEqual(events, [{ id: "L", reason: "automatic" }]);
});

test("automatic cleanup rechecks merge evidence at expiry when a card becomes commitless", () => {
  const { lead, tasks, sessions, cleanup, events } = fixture();
  cleanup.reconcile();
  assert.equal(cleanup.scheduled(lead), true);

  // Expiry must read the live card even without a board event.
  Object.assign(tasks.T, { commit: null, mergeCheck: { ok: null, commit: null, base: null } });
  mock.timers.tick(120_000);

  assert.equal(sessions.L, lead);
  assert.deepEqual(events, []);
});

test("turning off the setting during grace preserves an automatically scheduled lead", () => {
  const { team, sessions, cleanup, events } = fixture();
  cleanup.reconcile();
  team.autoRemoveFinishedLeads = false;
  mock.timers.tick(120_000);
  assert.ok(sessions.L);
  assert.deepEqual(events, []);
});

for (const automatic of [true, false]) {
  test(`${automatic ? "automatic" : "explicit"} lead cleanup preserves finished teammates with undelivered reports`, async () => {
    const { hub, lead, sessions, cleanup, events } = fixture({ automatic });
    const teammate = sessions.K = { id: "K", parent: lead.id, status: "done" };
    const queue = hub.rt(teammate.id).pendingReports;
    hub.runBlock = () => "provider hold";
    hub.queueLeadReport(teammate, "Work complete.");
    assert.equal(queue.length, 1);

    cleanup.reconcile();
    assert.equal(cleanup.scheduled(lead), false);
    assert.deepEqual(await cleanup.request(lead.id), { ok: false, reason: "waiting" });

    const report = queue.pop();
    if (automatic) cleanup.reconcile();
    else assert.deepEqual(await cleanup.request(lead.id), { ok: true });
    assert.equal(cleanup.scheduled(lead), true);

    // A report can be queued after arming. Expiry checks the runtime even without a hub event.
    queue.push(report);
    mock.timers.tick(120_000);
    assert.equal(sessions.L, lead);
    assert.equal(sessions.K, teammate);
    assert.deepEqual(queue, [report]);
    assert.deepEqual(events, []);
  });
}

for (const finalText of [null, "Work complete."]) {
  test(`Claude finish ${finalText ? "accepts the post-tool final answer" : "rejects pre-tool text at turn end"}`, async () => {
    const { hub, lead, sessions, cleanup, events } = fixture({ automatic: false, status: "running", card: false });
    Object.assign(lead, { provider: "claude", turns: 0 });
    const assistant = (...content) => hub.onClaude(lead, { type: "assistant", message: { content } });
    assistant({ type: "text", text: "I will finish now." }, { type: "tool_use", name: "finish", id: "finish" });
    assert.deepEqual(await cleanup.request(lead.id), { ok: true });
    hub.onClaude(lead, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "finish", content: "{}" }] } });
    if (finalText) {
      // A post-request preamble from another tool must not count either.
      assistant({ type: "text", text: "Checking the result." }, { type: "tool_use", name: "check", id: "check" });
      assistant({ type: "text", text: finalText });
    }
    hub.onClaude(lead, { type: "result", subtype: "success", result: finalText ?? "" });
    assert.equal(cleanup.scheduled(lead), !!finalText);
    mock.timers.tick(119_999);
    assert.equal(sessions.L, lead);
    mock.timers.tick(1);
    assert.equal(sessions.L, finalText ? undefined : lead);
    assert.deepEqual(events, finalText ? [{ id: "L", reason: "explicit" }] : []);
  });
}

for (const retryFinish of [false, true]) {
  test(`Claude finish without a final answer blocks automatic rearming until a valid ${retryFinish ? "finish" : "report"}`, async () => {
    const { hub, lead, sessions, cleanup, events } = fixture({ status: "running" });
    Object.assign(lead, { provider: "claude", turns: 0 });
    const assistant = (...content) => hub.onClaude(lead, { type: "assistant", message: { content } });
    const finish = async () => {
      assistant({ type: "text", text: "I will finish now." }, { type: "tool_use", name: "finish", id: "finish" });
      assert.deepEqual(await cleanup.request(lead.id), { ok: true });
      hub.onClaude(lead, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "finish", content: "{}" }] } });
    };
    await finish();
    hub.onClaude(lead, { type: "result", subtype: "success", result: "" });
    assert.equal(cleanup.scheduled(lead), false);
    for (let cycle = 0; cycle < 5; cycle++) {
      cleanup.reconcile();
      assert.equal(cleanup.scheduled(lead), false, "a later automatic check must still require a final answer");
      mock.timers.tick(30_000);
    }
    assert.equal(sessions.L, lead);
    assert.deepEqual(events, []);

    if (retryFinish) await finish();
    assistant({ type: "text", text: "Work complete." });
    hub.onClaude(lead, { type: "result", subtype: "success", result: "Work complete." });
    assert.equal(cleanup.scheduled(lead), true);
    mock.timers.tick(120_000);
    assert.equal(sessions.L, undefined);
    assert.deepEqual(events, [{ id: lead.id, reason: retryFinish ? "explicit" : "automatic" }]);
  });
}

for (const automatic of [false, true]) {
  test(`Gemini empty success cannot satisfy finish with automatic cleanup ${automatic ? "on" : "off"}`, async () => {
    const { hub, lead, tasks, sessions, cleanup, events } = fixture({ automatic, status: "running" });
    Object.assign(lead, { provider: "gemini", turns: 0 });
    const step = step_update => hub.onGemini(lead, { event: "step_update", step_update });
    const success = result => hub.onGemini(lead, { event: "result", result: { status: "OK", ...result } });
    assert.deepEqual(await cleanup.request(lead.id), { ok: true });
    if (automatic) step({ step_type: "agent_response", text_delta: "Finishing now." });
    step({ step_type: "tool", state: "DONE" });
    success({ response: " " });

    assert.equal(cleanup.scheduled(lead), false);
    cleanup.reconcile();
    assert.equal(cleanup.scheduled(lead), false);
    mock.timers.tick(120_000);
    assert.equal(sessions.L, lead);
    assert.deepEqual(events, []);

    if (automatic) {
      assert.deepEqual(await cleanup.request(lead.id), { ok: true });
      assert.equal(cleanup.scheduled(lead), true);

      // Revoking this request must leave the older report requirement in place.
      tasks.T.stage = "merge";
      hub.emit("tasks", hub.tasks);
      assert.equal(cleanup.scheduled(lead), false);
      tasks.T.stage = "done";
      hub.emit("tasks", hub.tasks);
      assert.equal(cleanup.scheduled(lead), false);
      mock.timers.tick(120_000);
      assert.equal(sessions.L, lead);
      assert.deepEqual(events, []);
    }

    hub.rt(lead.id).agyTurn = { text: "", ended: false };
    hub.touch(lead, { status: "running" });
    if (automatic) {
      step({ step_type: "agent_response", text_delta: "Work complete." });
      success();
    } else {
      assert.deepEqual(await cleanup.request(lead.id), { ok: true });
      success({ response: "Work complete." });
    }
    assert.equal(cleanup.scheduled(lead), true);
    mock.timers.tick(120_000);
    assert.equal(sessions.L, undefined);
    assert.deepEqual(events, [{ id: lead.id, reason: automatic ? "automatic" : "explicit" }]);
  });
}

function scratchGit(t) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-lead-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const commit = () => git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "test");
  git("init", "-qb", "develop");
  commit();
  git("switch", "-qc", "fix/candidate");
  commit();
  git("switch", "-q", "develop");
  git("merge", "-q", "--ff-only", "fix/candidate");
  return { root, git, commit };
}

test("finish accepts an integrated SHA without stored merge proof and keeps the done card", async t => {
  const { root, git } = scratchGit(t);
  const { lead, cleanup, tasks, sessions, events } = fixture({ root, automatic: false });
  const sha = git("rev-parse", "develop");
  Object.assign(tasks.T, { commit: sha, mergeCheck: null });
  assert.deepEqual(await cleanup.request(lead.id), { ok: true });
  await cleanup.pending.get(lead.id)?.checking;
  mock.timers.tick(120_000);
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(sessions.L, undefined);
  assert.deepEqual(events, [{ id: lead.id, reason: "explicit" }]);
  assert.deepEqual([tasks.T.stage, tasks.T.commit], ["done", sha]);
});

test("both finish paths refuse a SHA removed from the integration branch during grace", async t => {
  const { root, git } = scratchGit(t);
  const { lead, cleanup, tasks, sessions, events } = fixture({ root });
  const sha = git("rev-parse", "develop");
  Object.assign(tasks.T, { commit: sha, mergeCheck: { ok: true, commit: sha } });
  cleanup.reconcile();
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(cleanup.scheduled(lead), true);
  git("reset", "-q", "--hard", "develop^");
  mock.timers.tick(120_000);
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(sessions.L, lead);
  assert.deepEqual(events, []);
  assert.deepEqual(await cleanup.request(lead.id), { ok: false, reason: "board" });
});

for (const automatic of [true, false]) {
  test(`${automatic ? "automatic cleanup preserves the lead" : "explicit finish removes the lead"} with a card closed without a commit`, async t => {
    const { root, git } = scratchGit(t);
    const bin = fakeCliBin({ scenario: [{ event: "result", result: { status: "OK", response: "Work complete." } }] });
    t.after(() => bin.cleanup());
    const { hub, lead, cleanup, sessions, tasks, events } = fixture({ root, automatic, card: false });
    t.after(() => hub.stopAll());
    hub.spawnCli = fakeSpawner(bin);
    Object.assign(lead, { provider: "gemini", model: "gemini-fake-flash", perm: "auto", cwd: root, turns: 0 });
    const head = git("rev-parse", "HEAD");
    const card = await hub.setTask(lead.id, { title: "Work without a commit" });

    hub.startGemini(lead, "Finish the work.");
    const closed = once(hub.rt(lead.id).proc, "close");
    await hub.setTask(lead.id, { id: card.id, stage: "done", ...(automatic ? {} : { commit: null }) });
    assert.equal(card.stage, "done");
    const { ok, commit, base } = card.mergeCheck;
    assert.deepEqual({ ok, commit, base }, { ok: null, commit: null, base: null });
    const result = automatic ? null : await cleanup.request(lead.id);
    assert.deepEqual(await closed, [0, null]);
    assert.equal(lead.last, "Work complete.");
    assert.ok(bin.calls().some(call => call.bin === "agy" && call.cwd === root));
    if (!automatic) assert.deepEqual(result, { ok: true });

    mock.timers.tick(119_999);
    assert.equal(sessions.L, lead);
    mock.timers.tick(1);
    assert.equal(sessions.L, automatic ? lead : undefined);
    assert.deepEqual(events, automatic ? [] : [{ id: lead.id, reason: "explicit" }]);
    assert.equal(tasks[card.id], card);
    assert.equal(git("rev-parse", "HEAD"), head);
  });
}

for (const automatic of [true, false]) {
  test(`${automatic ? "auto-close" : "explicit done"} branch proof must still match at arming and expiry`, async t => {
    const { root, git, commit } = scratchGit(t);
    const { hub, lead, cleanup, tasks, sessions } = fixture({ root, automatic, status: "running", card: false });
    const ref = "fix/candidate";
    const card = await hub.setTask(lead.id, { title: "Merged work", stage: "merge", commit: ref });
    if (automatic) assert.deepEqual(await hub.autoCloseTasks(), [card.id]);
    else await hub.setTask(lead.id, { id: card.id, stage: "done" });
    const original = git("rev-parse", ref);
    assert.equal(card.mergeCheck.commit, original);

    git("switch", "-q", ref);
    commit();
    const unmerged = git("rev-parse", "HEAD");
    git("switch", "-q", "develop");
    lead.status = "idle";
    const settle = () => cleanup.pending.get(lead.id)?.checking;
    const arm = () => automatic ? cleanup.reconcile() : cleanup.request(lead.id);

    await arm();
    await settle();
    assert.equal(cleanup.scheduled(lead), false, "moved ref cannot start grace");
    git("branch", "-D", ref);
    await arm();
    await settle();
    assert.equal(cleanup.scheduled(lead), false, "unresolved ref cannot start grace");

    for (const move of [() => git("branch", "-f", ref, unmerged), () => git("branch", "-D", ref)]) {
      git("branch", "-f", ref, original);
      await arm();
      await settle();
      assert.equal(cleanup.scheduled(lead), true);
      move();
      mock.timers.tick(120_000);
      await settle();
      assert.equal(sessions.L, lead, "moved or deleted ref cannot authorize removal");
      assert.equal(tasks[card.id], card);
    }

    git("branch", ref, original);
    await arm();
    await settle();
    mock.timers.tick(120_000);
    await settle();
    assert.equal(sessions.L, undefined, "a ref matching the proof can authorize cleanup");
  });
}

for (const automatic of [true, false]) {
  test(`${automatic ? "auto-close" : "explicit done"} needs real integration branch proof despite a same-name tag`, async t => {
    const { root, git, commit } = scratchGit(t);
    const { hub, lead, cleanup, sessions } = fixture({ root, automatic, status: "running", card: false });
    const ref = "fix/candidate";
    git("switch", "-q", ref);
    commit();
    git("switch", "-q", "develop");
    git("tag", "develop", ref);
    const card = await hub.setTask(lead.id, { title: "Candidate work", stage: "merge", commit: ref });
    const close = () => automatic ? hub.autoCloseTasks() : hub.setTask(lead.id, { id: card.id, stage: "done" });

    await close();
    assert.equal(card.stage, "merge");
    assert.notEqual(card.mergeCheck?.ok, true);
    hub.touch(lead, { status: "idle" });
    cleanup.reconcile();
    assert.equal(cleanup.scheduled(lead), false);
    assert.deepEqual(await cleanup.request(lead.id), { ok: false, reason: "board" });
    mock.timers.tick(120_000);
    assert.equal(sessions.L, lead);

    git("merge", "-q", "--ff-only", ref);
    await close();
    assert.equal(card.stage, "done");
    assert.equal(card.mergeCheck.commit, git("rev-parse", `refs/heads/${ref}`));
    if (!automatic) assert.deepEqual(await cleanup.request(lead.id), { ok: true });
    await cleanup.pending.get(lead.id)?.checking;
    assert.equal(cleanup.scheduled(lead), true);
  });
}

for (const atExpiry of [false, true]) {
  for (const automatic of [true, false]) {
    test(`${automatic ? "auto-close" : "explicit done"} rejects a tag after branch deletion before ${atExpiry ? "expiry" : "arming"}`, async t => {
      const { root, git } = scratchGit(t);
      const { hub, lead, cleanup, sessions } = fixture({ root, automatic, status: "running", card: false });
      const ref = "fix/candidate";
      const card = await hub.setTask(lead.id, { title: "Merged work", stage: "merge", commit: ref });
      if (automatic) assert.deepEqual(await hub.autoCloseTasks(), [card.id]);
      else await hub.setTask(lead.id, { id: card.id, stage: "done" });
      const tip = git("rev-parse", `refs/heads/${ref}`);
      assert.equal(card.mergeCheck.commit, tip);
      git("tag", ref, tip);

      lead.status = "idle";
      const arm = () => automatic ? cleanup.reconcile() : cleanup.request(lead.id);
      const settle = () => cleanup.pending.get(lead.id)?.checking;
      if (atExpiry) {
        await arm();
        await settle();
        assert.equal(cleanup.scheduled(lead), true);
      }

      git("branch", "-D", ref);
      assert.equal(git("branch", "--list", ref), "");
      assert.equal(git("rev-parse", `refs/tags/${ref}`), tip);
      if (atExpiry) mock.timers.tick(120_000);
      else await arm();
      await settle();
      assert.equal(sessions.L, lead);
      assert.equal(cleanup.scheduled(lead), false);
    });
  }
}

for (const atExpiry of [false, true]) {
  for (const change of ["card", "lead"]) {
    test(`branch lookup rechecks the ${change} after awaiting Git at ${atExpiry ? "expiry" : "arming"}`, async t => {
      const { root, git } = scratchGit(t);
      const { lead, cleanup, tasks, sessions } = fixture({ root });
      const ref = "fix/candidate";
      const sha = git("rev-parse", ref);
      Object.assign(tasks.T, { commit: ref, mergeCheck: { ok: true, commit: sha, candidate: ref } });
      cleanup.reconcile();
      if (atExpiry) {
        await cleanup.pending.get(lead.id)?.checking;
        assert.equal(cleanup.scheduled(lead), true);
        mock.timers.tick(120_000);
      }
      const checking = cleanup.pending.get(lead.id)?.checking;
      if (change === "card") {
        // Both cards pass the structural check, but Git verified only the original.
        tasks.T = { ...tasks.T, commit: "other", mergeCheck: { ok: true, commit: sha, candidate: "other" } };
      } else lead.status = "running";
      await checking;
      assert.equal(sessions.L, lead);
      assert.equal(cleanup.scheduled(lead), false);
      assert.equal(cleanup.pending.has(lead.id), false);
    });
  }
}

for (const automatic of [true, false]) {
  test(`${automatic ? "automatic cleanup" : "explicit finish"} retains lead and teammate worktrees after a late ignored save`, async t => {
    const { root, git } = scratchGit(t);
    writeFileSync(join(root, ".git", "info", "exclude"), "draft.local\n");
    const dirs = ["lead", "teammate"].map(name => {
      const dir = join(root, name);
      git("worktree", "add", "-qb", name, dir);
      return dir;
    });
    const { hub, lead, cleanup, sessions } = fixture({ root, automatic });
    Object.assign(lead, { cwd: dirs[0], worktree: true });
    sessions.K = { id: "K", parent: lead.id, status: "done", cwd: dirs[1], worktree: true };
    hub.dropDelayMs = 1;
    const remove = mock.method(hub, "remove");
    const realGit = which("git");
    const bin = join(root, "bin");
    mkdirSync(bin);
    // Model an editor saving an ignored file immediately after Git has read a clean status.
    writeFileSync(join(bin, "git"), `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const out = execFileSync(${JSON.stringify(realGit)}, args);
if (${JSON.stringify(dirs)}.includes(args[1]) && args[2] === "status" && args.includes("--ignored=matching")) {
  writeFileSync(join(args[1], "draft.local"), "late save");
}
process.stdout.write(out);
`, { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath}`;
    t.after(() => { process.env.PATH = originalPath; });

    if (automatic) cleanup.reconcile();
    else assert.deepEqual(await cleanup.request(lead.id), { ok: true });
    mock.timers.tick(120_000);
    mock.timers.tick(1);
    await Promise.all(remove.mock.calls.map(call => call.result));
    assert.deepEqual(Object.keys(sessions), []);
    for (const dir of dirs) {
      assert.ok(existsSync(dir), "session cleanup must retain the worktree after an ignored save");
      // With no removal attempt, the editor can still save after a clean status.
      execFileSync("git", ["-C", dir, "status", "--porcelain", "--ignored=matching"]);
      assert.equal(readFileSync(join(dir, "draft.local"), "utf8"), "late save");
    }
  });
}

test("local-only review SHA verifies on its target with origin configured and enables automatic cleanup", async t => {
  const { root, git } = scratchGit(t);
  git("remote", "add", "origin", join(root, "missing-origin"));
  git("switch", "-q", "fix/candidate");
  git("commit", "--allow-empty", "-qm", "Reviewed work");
  const sha = git("rev-parse", "HEAD");
  git("switch", "-q", "develop");

  const { hub, lead, cleanup, sessions, team } = fixture({ root, status: "running", card: false });
  team.allowedPushBranches = ["release/stable"];
  git("branch", "release/stable");
  git("config", "branch.release/stable.remote", ".");
  const card = await hub.setTask(lead.id, { title: "Local candidate", stage: "merge", commit: sha });
  await hub.setTask(lead.id, { id: card.id, stage: "done" });
  assert.equal(card.stage, "merge");
  assert.equal(card.mergeCheck.reason, `${sha.slice(0, 7)} 커밋이 아직 release/stable에 없어요`);

  git("merge", "--no-ff", "-qm", "Unrelated integration", sha);
  assert.deepEqual(await hub.autoCloseTasks(), []);
  git("switch", "-q", "release/stable");
  git("merge", "--no-ff", "-qm", "Integrate reviewed work", sha);
  assert.deepEqual(await hub.autoCloseTasks({
    allPrs: async () => assert.fail("Local-only completion must not request PRs"),
  }), [card.id]);
  assert.equal(card.stage, "done");
  assert.equal(card.mergeCheck.commit, sha);
  assert.equal(card.mergeCheck.via, "commit");

  // Switching the default for future cards does not invalidate this card's local proof.
  team.allowedPushBranches = ["develop", "release/stable"];
  hub.touch(lead, { status: "idle" });
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(cleanup.scheduled(lead), true);
  mock.timers.tick(120_000);
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(sessions.L, undefined);
});

test("allowlisted completion and lead cleanup require the exact live push target", async t => {
  const { root, git } = scratchGit(t);
  const target = "release/stable";
  const remote = join(root, "origin.git");
  const sha = git("rev-parse", "develop");
  git("branch", target, "develop^");
  git("clone", "-q", "--bare", root, remote);
  git("remote", "add", "origin", remote);
  git("switch", "-q", target);
  git("merge", "-q", "--ff-only", sha);
  // Neither a stale tracking ref nor the live origin/develop can prove this target.
  git("update-ref", `refs/remotes/origin/${target}`, sha);

  const { hub, lead, cleanup, sessions, team } = fixture({ root, automatic: false, card: false });
  team.allowedPushBranches = [target];
  const manual = await hub.setTask(lead.id, { title: "Manual completion", stage: "merge", commit: sha });
  const automatic = await hub.setTask(lead.id, { title: "Automatic completion", stage: "merge", commit: sha });
  await hub.setTask(lead.id, { id: manual.id, stage: "done" });
  assert.equal(manual.stage, "merge");
  assert.match(manual.mergeCheck.reason, /origin\/release\/stable/);
  assert.deepEqual(await hub.autoCloseTasks(), []);
  assert.equal(automatic.stage, "merge");

  // Simulate cards persisted with valid-looking local-only proof before this check existed.
  for (const card of [manual, automatic]) {
    Object.assign(card, { stage: "done", mergeCheck: { ok: true, commit: sha, base: target } });
  }
  assert.deepEqual(await cleanup.request(lead.id), { ok: false, reason: "board" });
  team.autoRemoveFinishedLeads = true;
  cleanup.settingsChanged();
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(cleanup.scheduled(lead), false);
  assert.equal(sessions.L, lead);
  team.autoRemoveFinishedLeads = false;
  cleanup.settingsChanged();
  for (const card of [manual, automatic]) card.stage = "merge";

  git("commit", "--allow-empty", "-qm", "Advance the integration target");
  const remoteTip = git("rev-parse", "HEAD");
  git("push", "-q", "origin", `refs/heads/${target}:refs/heads/${target}`);
  await hub.setTask(lead.id, { id: manual.id, stage: "done" });
  assert.deepEqual([manual.stage, manual.mergeCheck.commit, manual.mergeCheck.base, manual.mergeCheck.remoteTip],
    ["done", sha, target, remoteTip]);
  assert.deepEqual(await hub.autoCloseTasks(), [automatic.id]);
  assert.match(automatic.mergeCheck.evidence, /origin\/release\/stable/);
  assert.deepEqual(await cleanup.request(lead.id), { ok: true });
  await cleanup.pending.get(lead.id)?.checking;
  mock.timers.tick(120_000);
  await cleanup.pending.get(lead.id)?.checking;
  assert.equal(sessions.L, undefined);
});

test("allowlisted cards pin the target and require the recorded full SHA", async t => {
  const { root, git } = scratchGit(t);
  const { hub, lead, cleanup, team } = fixture({ root, status: "running", card: false });
  git("branch", "release/stable");
  git("branch", "release/next");
  const sha = git("rev-parse", "develop");
  team.allowedPushBranches = ["release/stable", "develop"];
  const preferred = await hub.setTask(lead.id, { title: "Default target" });
  assert.equal(preferred.integrationTarget, "develop");

  team.allowedPushBranches = ["release/stable", "release/next"];
  const card = await hub.setTask(lead.id, { title: "#161 Select target", stage: "merge", commit: sha });
  assert.equal(card.integrationTarget, null);
  await hub.setTask(lead.id, { id: card.id, stage: "done" });
  assert.equal(card.stage, "merge");
  assert.match(card.mergeCheck.reason, /통합 브랜치를 지정/);
  await assert.rejects(hub.setTask(lead.id, { id: card.id, integrationTarget: "develop" }), { status: 400 });
  await hub.setTask(lead.id, { id: card.id, integrationTarget: "release/stable" });
  await assert.rejects(hub.setTask(lead.id, { id: card.id, integrationTarget: "release/next" }), { status: 400 });

  await hub.setTask(lead.id, { id: card.id, stage: "done", commit: sha.slice(0, 8) });
  assert.equal(card.stage, "merge");
  assert.match(card.mergeCheck.reason, /전체 SHA/);
  assert.equal(card.commit, sha);
  await hub.setTask(lead.id, { id: card.id, stage: "done", commit: sha });
  assert.equal(card.stage, "done");
  assert.deepEqual({ sha: card.mergeCheck.commit, base: card.mergeCheck.base }, { sha, base: "release/stable" });
  team.allowedPushBranches = ["release/next"];
  assert.equal(await cleanup.verifyCandidates(cleanup.candidates(lead.id)), false);
  team.allowedPushBranches = ["release/stable"];
  assert.equal(await cleanup.verifyCandidates(cleanup.candidates(lead.id)), true);
});
