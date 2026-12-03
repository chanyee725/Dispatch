import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enterStage } from "../../server/dispatch/tasks.js";
import { Store } from "../../server/dispatch/dispatch-store.js";

const M = 60_000;

test("enterStage records stage and time only", () => {
  const t = { stage: "plan", createdAt: 0, stageAt: 0, stages: [{ stage: "plan", at: 0 }] };
  enterStage(t, "impl", 5 * M);
  enterStage(t, "test", 20 * M);
  assert.equal(t.stage, "test");
  assert.equal(t.stageAt, 20 * M);
  assert.deepEqual(t.stages, [{ stage: "plan", at: 0 }, { stage: "impl", at: 5 * M }, { stage: "test", at: 20 * M }]);
  assert.deepEqual(Object.keys(t.stages[1]).sort(), ["at", "stage"]);
});

test("enterStage seeds history for tasks saved before it existed", () => {
  const t = { stage: "impl", createdAt: 0, stageAt: 3 * M };
  enterStage(t, "review", 10 * M);
  assert.deepEqual(t.stages, [{ stage: "impl", at: 3 * M }, { stage: "review", at: 10 * M }]);
});

test("history is capped", () => {
  const t = { stage: "plan", stageAt: 0, stages: [] };
  for (let i = 0; i < 100; i++) enterStage(t, i % 2 ? "impl" : "review", i);
  assert.equal(t.stages.length, 40);
});

import { defaultEta, stageMedianMinutes } from "../../server/dispatch/tasks.js";
import { Hub } from "../../server/dispatch/hub.js";

const done = (...spans) => {
  // spans: [stage, minutes] visited in order, then done (closed with a confirmed merge)
  const stages = [];
  let at = 0;
  for (const [stage, min] of spans) { stages.push({ stage, at }); at += min * M; }
  stages.push({ stage: "done", at });
  return { stage: "done", stages, mergeCheck: { ok: true } };
};

test("stageMedianMinutes: median of the same stage in finished tasks only (#1028)", () => {
  const tasks = [
    done(["plan", 2], ["impl", 10], ["review", 4]),
    done(["plan", 1], ["impl", 30], ["review", 6]),
    done(["impl", 20], ["review", 5], ["impl", 6]),
    { stage: "review", stages: [{ stage: "review", at: 0 }, { stage: "test", at: 99 * M }] },
  ];
  assert.equal(stageMedianMinutes(tasks, "impl"), 15); // 6, 10, 20, 30
  assert.equal(stageMedianMinutes(tasks, "review"), 5);
  assert.equal(stageMedianMinutes(tasks, "test"), null, "an open task's stages don't count");
  assert.equal(stageMedianMinutes(tasks, "blocked"), null);
  assert.equal(stageMedianMinutes([], "impl"), null);
});

test("stageMedianMinutes: only merged tasks count, and a stage passed in under a minute is left out", () => {
  const dropped = { ...done(["impl", 2]), mergeCheck: { ok: null } }; // closed without a commit
  const failed = { ...done(["impl", 3]), mergeCheck: { ok: false } };
  const tasks = [done(["plan", 0.5], ["impl", 40]), dropped, failed, done(["plan", 0.2], ["impl", 50])];
  assert.equal(stageMedianMinutes(tasks, "impl"), 45);
  assert.equal(stageMedianMinutes(tasks, "plan"), null);
});

test("defaultEta keeps a lead ETA still ahead, else estimates or clears", () => {
  const hist = [done(["review", 8])];
  const lead = { stage: "review", etaAt: 50 * M, etaEstimated: false };
  defaultEta(lead, hist, 10 * M);
  assert.equal(lead.etaAt, 50 * M);
  const late = { stage: "review", etaAt: 5 * M, etaEstimated: false };
  defaultEta(late, hist, 10 * M);
  assert.deepEqual([late.etaAt, late.etaEstimated], [18 * M, true]);
  const none = { stage: "test", etaAt: 20 * M, etaEstimated: true };
  defaultEta(none, hist, 10 * M);
  assert.deepEqual([none.etaAt, none.etaEstimated, none.etaSetAt], [null, false, null]);
  const blocked = { stage: "blocked", etaAt: null };
  defaultEta(blocked, hist, 0);
  assert.equal(blocked.etaAt, null);
});

test("setTask fills etaAt from history on a new stage without eta_minutes", async () => {
  const hub = Object.assign(Object.create(Hub.prototype), {
    live: new Map(),
    store: { data: { sessions: { lead: { id: "lead", parent: null } }, settings: {}, tasks: { old: { id: "old", lead: "lead", title: "지난 일", ...done(["plan", 3], ["review", 12]) } } }, save() {} },
  });
  hub.emit = () => true;
  const t = await hub.setTask("lead", { title: "새 일" });
  assert.equal(t.etaEstimated, true);
  assert.ok(Math.abs(t.etaAt - Date.now() - 3 * M) < 5000);
  assert.match(hub.boardNote("lead"), /분 남음\(예상\)/, "the lead sees the estimate is not its own promise");
  await hub.setTask("lead", { id: t.id, stage: "impl" });
  assert.deepEqual([t.etaAt, t.etaEstimated], [null, false], "no impl history: empty");
  await hub.setTask("lead", { id: t.id, stage: "review", eta_minutes: 40 });
  assert.equal(t.etaEstimated, false);
  await hub.setTask("lead", { id: t.id, stage: "test" });
  assert.deepEqual([t.etaAt, t.etaRefreshNeeded], [null, true]);
  assert.match(hub.boardNote("lead"), /ETA를 다시 입력해 주세요/);
  assert.equal(t.stuck, null);
});

function etaHub(tasks = {}) {
  return new Hub({
    root: process.cwd(),
    store: {
      data: {
        sessions: { lead: { id: "lead", canSpawn: true, status: "idle", provider: "claude" } },
        settings: { guard: { enabled: false } },
        tasks,
        seq: 0,
      },
      save() {},
    },
    roles: [{ id: "impl", name: "구현자", model: "test", perm: "auto" }],
    models: [{ id: "test", provider: "claude" }],
    limits: new EventEmitter(),
  });
}

test("ETA refresh follows owner and team membership changes", async (test) => {
  const hub = etaHub();
  // Exercise the actual roster mutation and board events without launching a provider process.
  test.mock.method(hub, "start", () => {});
  const changed = [];
  hub.on("tasks", tasks => changed.push(tasks.map(t => [t.id, t.etaRefreshNeeded])));
  const { id } = await hub.setTask("lead", { title: "작업", stage: "impl", owner: "worker-a", eta_minutes: 20 });
  const update = input => hub.setTask("lead", { id, ...input });
  const task = hub.store.data.tasks[id];
  const original = task.etaAt;
  await update({ owner: "worker-a", note: "진행 중" });
  assert.equal(task.etaAt, original);
  await update({ owner: "worker-b" });
  assert.deepEqual([task.etaAt, task.etaRefreshNeeded], [null, true]);
  await update({ owner: "worker-c", eta_minutes: 12 });
  assert.equal(task.etaRefreshNeeded, undefined);
  assert.ok(task.etaAt > Date.now());
  assert.match(hub.boardNote("lead"), /12분 남음/);

  const other = await hub.setTask(null, { title: "별도 작업", stage: "impl", eta_minutes: 30 });
  const [member] = await hub.create({ parent: "lead", items: [{ role: "impl" }], worktree: false });
  assert.deepEqual(changed.at(-1).find(([taskId]) => taskId === id), [id, true]);
  assert.ok(other.etaAt > Date.now());
  await update({ eta_minutes: 10 });
  hub.touch(hub.get(member.id), { status: "idle" });
  assert.ok(task.etaAt > Date.now(), "a finished turn keeps the team member");
  hub.kill(member.id);
  assert.deepEqual(changed.at(-1).find(([taskId]) => taskId === id), [id, true]);
  await update({ eta_minutes: 8 });
  await hub.remove(member.id);
  assert.ok(task.etaAt > Date.now(), "removing an already-ended session does not invalidate the refreshed ETA");
});

async function rosterEtaFixture(parent, status) {
  const hub = etaHub();
  const { sessions } = hub.store.data;
  sessions.lead.folder = "project";
  sessions.next = { ...sessions.lead, id: "next" };
  sessions.member = { id: "member", parent, status, provider: "claude" };
  const makeCard = (lead, title) => hub.setTask(lead, { title, stage: "impl", eta_minutes: 20 });
  const source = await makeCard("lead", "Source");
  const destination = await makeCard("next", "Destination");
  const unrelated = await makeCard(null, "Unassigned");
  const events = [];
  hub.on("tasks", tasks => events.push(structuredClone(tasks)));
  return { hub, source, destination, unrelated, events, makeCard };
}

test("setParent refreshes ETAs for changes to the active roster", async t => {
  for (const [name, from, to, status, affected] of [
    ["attach", null, "lead", "waiting", ["lead"]],
    ["detach", "lead", null, "waiting", ["lead"]],
    ["reparent", "lead", "next", "waiting", ["lead", "next"]],
    ["same parent", "lead", "lead", "waiting", []],
    ["inactive member", "lead", "next", "done", []],
  ]) {
    await t.test(name, async () => {
      const { hub, source, destination, unrelated, events } = await rosterEtaFixture(from, status);
      const cards = [source, destination, unrelated];
      const etas = cards.map(card => card.etaAt);
      hub.setParent("member", to);
      assert.equal(hub.get("member").parent, to);
      assert.equal(events.length, affected.length ? 1 : 0);
      for (const [i, card] of cards.entries()) {
        const refresh = affected.includes(card.lead);
        assert.deepEqual([card.etaAt, card.etaRefreshNeeded], refresh ? [null, true] : [etas[i], undefined]);
        if (affected.length) assert.deepEqual(events[0].find(task => task.id === card.id), card);
      }
    });
  }
});

test("handoffTask publishes ETAs for both teams in the same board event when an active member moves", async t => {
  for (const [name, parent, status, sessionIds, refresh] of [
    ["active member moves", "lead", "waiting", ["member"], true],
    ["card only", "lead", "waiting", [], false],
    ["member already on destination team", "next", "waiting", ["member"], false],
    ["inactive member moves", "lead", "done", ["member"], false],
  ]) {
    await t.test(name, async () => {
      const { hub, source, destination, unrelated, events, makeCard } = await rosterEtaFixture(parent, status);
      const transferred = await makeCard("lead", "Transferred");
      events.length = 0;
      const cards = [source, destination, transferred, unrelated];
      const etas = cards.map(card => card.etaAt);
      hub.handoffTask(transferred.id, { fromLead: "lead", toLead: "next", sessionIds });
      assert.equal(hub.get("member").parent, sessionIds.length ? "next" : parent);
      assert.equal(transferred.lead, "next");
      assert.equal(events.length, 1);
      for (const [i, card] of cards.entries()) {
        const expected = refresh && card.lead ? [null, true] : [etas[i], undefined];
        assert.deepEqual([card.etaAt, card.etaRefreshNeeded], expected);
        assert.deepEqual(events[0].find(task => task.id === card.id), card);
      }
    });
  }
});

test("blocked and done cards discard ETA, including cards saved with a deadline days ago", async () => {
  const now = Date.now();
  const oldEta = { etaAt: now - 4320 * M, etaSetAt: now - 4330 * M, stuck: { reason: "over-eta" } };
  const blocked = { ...oldEta, id: "blocked", lead: "lead", stage: "blocked", updatedAt: now };
  const closed = { ...oldEta, id: "closed", lead: "lead", stage: "done", updatedAt: now };
  const hub = etaHub({ blocked, closed });
  for (const task of [blocked, closed]) {
    assert.deepEqual([task.etaAt, task.etaSetAt, task.stuck], [null, null, null]);
  }
  assert.doesNotMatch(hub.boardNote("lead"), /4320분 지연/);

  const card = await hub.setTask("lead", { title: "작업", stage: "impl", eta_minutes: 20 });
  await hub.setTask("lead", { id: card.id, stage: "blocked", blocked_reason: "승인 대기", eta_minutes: 45 });
  assert.deepEqual([card.etaAt, card.etaSetAt, card.etaRefreshNeeded], [null, null, undefined]);
  await hub.setTask("lead", { id: card.id, stage: "impl", eta_minutes: 10 });
  assert.ok(card.etaAt > now);
  await hub.setTask("lead", { id: card.id, stage: "done" });
  assert.deepEqual([card.etaAt, card.etaSetAt, card.etaRefreshNeeded], [null, null, undefined]);
});

test("removing a lead keeps its board cards through a state reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "dispatch-task-retention-"));
  const store = new Store(root);
  const reloaded = new Store(root);
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init");
    const openHub = (state) => new Hub({ root, store: state, limits: new EventEmitter() });
    const lead = "lead-1";
    store.data.sessions[lead] = { id: lead, provider: "claude", role: "lead", canSpawn: true, status: "idle", folder: "alpha" };
    const now = Date.now();
    store.data.tasks = {
      legacy: { id: "legacy", lead, stage: "impl", createdAt: now - 2, updatedAt: now, note: "" },
      unknown: { id: "unknown", lead: "missing", stage: "impl", createdAt: now - 1, updatedAt: now, note: "" },
    };
    store.data.tickets = { removed: { lead }, kept: { lead: "lead-2" } };
    const hub = openHub(store);
    assert.equal(store.data.tasks.legacy.folder, "alpha", "backfill from the saved lead");
    assert.equal(store.data.tasks.unknown.folder, undefined, "leave unknown project membership unset");

    const active = await hub.setTask(lead, { title: "Active", stage: "impl", eta_minutes: 4 });
    await hub.setTask(lead, { id: active.id, stage: "test" });
    const finished = await hub.setTask(lead, { title: "Finished" });
    await hub.setTask(lead, { id: finished.id, stage: "done" });
    assert.deepEqual([active.folder, finished.folder], ["alpha", "alpha"]);
    assert.equal((await hub.setTask(null, { id: active.id })).folder, "alpha", "updates keep the assigned project");
    store.data.tasks.expired = { ...finished, id: "expired", updatedAt: Date.now() - 7 * 60 * M };
    const cards = structuredClone([store.data.tasks.legacy, store.data.tasks.unknown, active, finished]);

    await hub.remove(lead);
    assert.equal(hub.get(lead), undefined);
    assert.deepEqual(store.data.tickets, { kept: { lead: "lead-2" } });
    assert.deepEqual(hub.tasks, cards, "only the active and recently finished cards stay visible");

    await store.flush();
    await reloaded.load();
    const restarted = openHub(reloaded);
    assert.equal(restarted.get(lead), undefined);
    assert.deepEqual(restarted.tasks, cards, "ID, lead, ETA and stage history survive the reload");
    assert.ok(reloaded.data.tasks.expired, "the age rule hides older cards without deleting them");
    restarted.removeTask(finished.id);
    assert.deepEqual(restarted.tasks.map(t => t.id), ["legacy", "unknown", active.id]);
  } finally {
    await store.close();
    await reloaded.close();
    await rm(root, { recursive: true, force: true });
  }
});
