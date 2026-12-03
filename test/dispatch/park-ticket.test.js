import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../server/dispatch/dispatch-store.js";
import { Hub } from "../../server/dispatch/hub.js";
import { ROLES } from "../../server/dispatch/roles.js";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-park-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "develop");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  const store = new Store(root);
  const stores = new Set();
  function open(state = store) {
    stores.add(state);
    const limits = Object.assign(new EventEmitter(), { claude: {} });
    const models = [{ id: "claude-sonnet-5-5", provider: "claude", contextWindow: 200_000 }];
    return new Hub({ root, store: state, limits, models, roles: ROLES, port: 0 });
  }
  const hub = open();
  t.after(async () => {
    for (const state of stores) if (!state.closed) await state.close();
    await rm(root, { recursive: true, force: true });
  });
  return { hub, store, root, git, open };
}

test("blocked transitions require a single line and legacy cards can still be edited", async t => {
  const { hub } = await setup(t);
  const card = await hub.setTask(null, { title: "Release", stage: "impl" });
  await assert.rejects(hub.setTask(null, { id: card.id, stage: "blocked" }), { status: 400 });
  await assert.rejects(hub.setTask(null, { id: card.id, stage: "blocked", blocked_reason: "one\ntwo" }), { status: 400 });
  assert.equal(card.stage, "impl");
  await hub.setTask(null, { id: card.id, stage: "blocked", blocked_reason: "  Waiting for approval " });
  assert.equal(card.blockedReason, "Waiting for approval");
  delete card.blockedReason;
  await hub.setTask(null, { id: card.id, note: "Legacy update" });
  await hub.setTask(null, { id: card.id, stage: "review" });
  assert.equal(card.blockedReason, undefined);
});

test("park retries use one durable ticket, keep dirty worktrees and leave usage tickets intact", async t => {
  const { hub, store, root, git, open } = await setup(t);
  hub.dropDelayMs = 10;
  hub.start = () => {};
  const commonPrompt = "Ship the board update. Contact: fake@example.invalid";
  const [lead] = await hub.create({ items: [{ role: "lead" }], commonPrompt });
  assert.equal(lead.commonPrompt, undefined, "private startup brief is excluded from session API");
  const [child] = await hub.create({ items: [{ role: "lead" }], parent: lead.id, commonPrompt: "Work on a branch" });
  await writeFile(join(child.cwd, "dirty.txt"), "keep this");
  hub.rt(lead.id).lastText = "Do not persist this conversation";
  const task = await hub.setTask(lead.id, { title: "Park work", note: "Keep this board note" });
  const other = await hub.setTask(null, { title: "Other work" });
  const usage = { id: "usage", lead: lead.id, status: "open", createdAt: 1, updatedAt: 1, items: [], team: [] };
  store.data.tickets = { usage };

  await assert.rejects(hub.parkTask(task.id, { reason: "Pause", lead: "another" }), { status: 409 });
  const brokenFlush = t.mock.method(store, "flush", () => Promise.reject(new Error("unwritable")));
  await assert.rejects(hub.parkTask(task.id, { reason: "Pause" }), { status: 503 });
  assert.ok(hub.get(lead.id));
  assert.equal(store.data.tasks[task.id], task);
  brokenFlush.mock.restore();

  const both = await Promise.all([hub.parkTask(task.id, { reason: "Pause" }), hub.parkTask(task.id, { reason: "Retry" })]);
  const [parked] = both;
  assert.equal(parked.id, both[1].id);
  assert.equal(parked.reason, "Pause");
  assert.deepEqual(parked.revisions, [lead, child].map(s => ({ branch: s.branch, sha: git("rev-parse", s.branch) })));
  assert.equal(hub.get(lead.id), undefined);
  assert.equal(hub.get(child.id), undefined);
  assert.equal(store.data.tasks[task.id], undefined);
  assert.equal(store.data.tasks[other.id], other);
  assert.equal(store.data.tickets.usage, usage);
  assert.equal(parked.commonPrompt, undefined);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(await readFile(join(child.cwd, "dirty.txt"), "utf8"), "keep this");

  const reopened = new Store(root);
  await reopened.load();
  const fresh = open(reopened);
  const saved = reopened.data.tickets[parked.id];
  assert.equal(saved.commonPrompt, "Ship the board update. Contact: [가림]");
  assert.equal(saved.note, "Keep this board note");
  saved.createdAt = saved.updatedAt = 1;
  assert.ok(fresh.tickets.some(ticket => ticket.id === parked.id));
  assert.equal(fresh.resumeTicket(parked.id), false, "the usage reset path leaves parked tickets open");

  fresh.start = (_session, _brief, _images, acknowledge) => acknowledge(false);
  await assert.rejects(fresh.restartParkedTicket(parked.id), { status: 503 });
  assert.equal(saved.status, "open");
  assert.equal(fresh.sessions.length, 0);
  assert.deepEqual(fresh.tasks.map(s => s.id), [other.id]);

  let starts = 0;
  fresh.start = (_session, brief, _images, acknowledge) => {
    starts++;
    assert.ok(brief.startsWith(saved.commonPrompt + "\n\n"));
    assert.ok(brief.includes(saved.note));
    assert.ok(brief.includes(parked.revisions[1].sha));
    assert.ok(!brief.includes("Do not persist this conversation"));
    setImmediate(() => acknowledge(true));
  };
  const [first, second] = await Promise.all([fresh.restartParkedTicket(parked.id), fresh.restartParkedTicket(parked.id)]);
  assert.equal(starts, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(await fresh.restartParkedTicket(parked.id), first);
  assert.notEqual(first.leadId, lead.id);
  assert.notEqual(first.taskId, task.id);
  assert.equal(saved.status, "resumed");
  assert.equal(reopened.data.tasks[first.taskId].lead, first.leadId);
  assert.equal(reopened.data.tickets.usage.status, "open");
  const reparked = await fresh.parkTask(first.taskId, { reason: "Wait for review" });
  for (const revision of parked.revisions) assert.ok(reparked.revisions.some(r => r.branch === revision.branch && r.sha === revision.sha));
});

test("a legacy park intent with a mismatched team preserves the card and sessions", async t => {
  const { hub, store, root, git, open } = await setup(t);
  hub.start = () => {};
  const [lead] = await hub.create({ items: [{ role: "lead" }] });
  const task = await hub.setTask(lead.id, { title: "Park while a teammate joins" });
  const flush = store.flush.bind(store);
  const interrupted = new Store(root);
  const [late] = await hub.create({ items: [{ role: "impl", model: lead.model }] });
  git("-C", late.cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "new teammate work");
  const sha = git("-C", late.cwd, "rev-parse", "HEAD");
  await writeFile(join(late.cwd, "local.txt"), "new teammate's local work");
  t.mock.method(store, "flush", async () => {
    if (hub.get(late.id).parent) return flush();
    // Older servers let a teammate appear in the serialized sessions but outside the intent.
    hub.get(late.id).parent = lead.id;
    await flush();
    await interrupted.load();
  });

  const outcome = await hub.parkTask(task.id, { reason: "Pause" }).then(ticket => ({ ticket }), error => ({ error }));
  await t.test("live cleanup aborts and durably discards the park intent", async () => {
    assert.ok(hub.get(late.id) || outcome.ticket?.revisions.some(r => r.sha === sha),
      "a late teammate must survive if the parked ticket lacks its revision");
    assert.equal(outcome.error?.status, 409);
    assert.ok(hub.get(lead.id));
    assert.equal(store.data.tasks[task.id], task);
    assert.deepEqual(JSON.parse(await readFile(store.file, "utf8")).tickets, {});
  });

  await t.test("recovery from the saved intent also aborts", async () => {
    const recovered = open(interrupted);
    assert.ok(recovered.get(late.id), "recovery must not remove a late teammate");
    assert.ok(recovered.get(lead.id));
    assert.ok(recovered.tasks.some(card => card.id === task.id));
    assert.equal(recovered.tickets.length, 0);
    assert.equal(git("-C", late.cwd, "rev-parse", "HEAD"), sha);
    assert.equal(await readFile(join(late.cwd, "local.txt"), "utf8"), "new teammate's local work");
  });
});

test("a teammate cannot join after the park snapshot is serialized", async t => {
  const { hub, store, root, open } = await setup(t);
  const starts = [];
  hub.start = session => starts.push(session.id);
  const [lead] = await hub.create({ items: [{ role: "lead" }], worktree: false });
  const [child] = await hub.create({ items: [{ role: "impl", model: lead.model }], parent: lead.id, worktree: false });
  const task = await hub.setTask(lead.id, { title: "Park a stable snapshot", lane: "normal" });
  const unrelated = await hub.setTask(null, { title: "Keep this card" });
  const interrupted = new Store(root);
  const flush = store.flush.bind(store);
  let attempt;
  let snapshot;
  t.mock.method(store, "flush", async () => {
    await flush();
    if (attempt) return;
    // The durable intent is already written, but park has not stopped any sessions yet.
    attempt = await hub.create({ items: [{ role: "impl", model: lead.model }], parent: lead.id, worktree: false })
      .then(([session]) => ({ session }), error => ({ error }));
    await interrupted.load();
    snapshot = Object.values(interrupted.data.tickets)[0];
  });

  const outcome = await hub.parkTask(task.id, { reason: "Pause" }).then(ticket => ({ ticket }), error => ({ error }));
  assert.equal(snapshot.status, "parking");
  assert.deepEqual(snapshot.parkingSessionIds, [lead.id, child.id]);
  const recovered = open(interrupted);
  if (attempt.session) {
    assert.ok(recovered.get(attempt.session.id), "an accepted start must survive recovery");
    assert.ok(recovered.get(child.id), "recovery must preserve the existing team on rollback");
    assert.ok(recovered.tasks.some(card => card.id === task.id), "recovery must preserve the original card on rollback");
  }
  assert.equal(attempt.error?.status, 409);
  assert.deepEqual(starts, [lead.id, child.id]);
  assert.equal(outcome.ticket?.status, "open");
  assert.deepEqual(recovered.sessions, []);
  assert.deepEqual(recovered.tasks.map(card => card.id), [unrelated.id]);
  assert.deepEqual(recovered.tickets, [outcome.ticket]);
});

test("parking cannot snapshot a team with a start already in progress", async t => {
  const { hub, store, root, git, open } = await setup(t);
  hub.start = () => {};
  const [lead] = await hub.create({ items: [{ role: "lead" }] });
  const [child] = await hub.create({ items: [{ role: "impl", model: lead.model }], parent: lead.id });
  const task = await hub.setTask(lead.id, { title: "Keep the team while a start is pending" });
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const resolveFolder = hub.resolveFolder.bind(hub);
  const gate = t.mock.method(hub, "resolveFolder", async (...args) => {
    entered.resolve();
    await proceed.promise;
    return resolveFolder(...args);
  });
  const pending = hub.create({ items: [{ role: "impl", model: lead.model }], parent: lead.id });
  await entered.promise;
  let outcome;
  try {
    outcome = await hub.parkTask(task.id, { reason: "Pause" }).then(ticket => ({ ticket }), error => ({ error }));
  } finally {
    proceed.resolve();
  }
  const result = await pending.then(([session]) => ({ session }), error => ({ error }));
  gate.mock.restore();

  assert.equal(outcome.error?.status, 409, "an accepted start must finish before a park snapshot");
  const { session } = result;
  assert.ok(session, "the admitted start can still finish");
  await writeFile(join(session.cwd, "local.txt"), "new teammate work");
  await store.flush();
  const interrupted = new Store(root);
  await interrupted.load();
  const recovered = open(interrupted);
  assert.deepEqual(recovered.sessions.map(member => member.id), [lead.id, child.id, session.id]);
  assert.deepEqual(recovered.tasks.map(card => card.id), [task.id]);
  assert.deepEqual(recovered.tickets, []);

  const ticket = await hub.parkTask(task.id, { reason: "Retry after the start" });
  assert.ok(ticket.revisions.some(revision => revision.branch === session.branch && revision.sha === git("rev-parse", session.branch)));
  assert.equal(await readFile(join(session.cwd, "local.txt"), "utf8"), "new teammate work");
});

test("a resume write failure cannot start an extra lead on retry", async t => {
  for (const reopen of [false, true]) {
    await t.test(reopen ? "retry after reopening" : "retry in the same hub", async t => {
      const { hub, store, root, open } = await setup(t);
      const task = await hub.setTask(null, { title: "Resume once", lane: "normal", note: "Continue after review" });
      const ticket = await hub.parkTask(task.id, { reason: "Pause" });
      const started = [];
      hub.start = (session, _brief, _images, acknowledge) => {
        started.push(session.id);
        acknowledge(true);
      };
      const flush = store.flush.bind(store);
      const failure = t.mock.method(store, "flush", () => {
        if (store.data.tickets[ticket.id].status === "resumed") {
          return Promise.reject(Object.assign(new Error("unwritable"), { code: "EIO" }));
        }
        return flush();
      });
      await assert.rejects(hub.restartParkedTicket(ticket.id), { status: 503 });
      failure.mock.restore();

      let retry = hub;
      if (reopen) {
        // Simulate a crash before any delayed save can change the durable state.
        clearTimeout(store.timer);
        store.closed = true;
        const saved = new Store(root);
        await saved.load();
        retry = open(saved);
      }
      const checks = [];
      retry.start = (session, _brief, _images, acknowledge) => {
        started.push(session.id);
        const saved = readFile(retry.store.file, "utf8").then(JSON.parse);
        const reserved = retry.store.data.tickets[ticket.id];
        const edits = assert.rejects(retry.setTask(session.id, { title: "Too early" }), { status: 409 });
        const children = assert.rejects(retry.create({ items: [{ role: "lead" }], parent: session.id }), { status: 400 });
        const directEdit = assert.rejects(retry.setTask(null, { id: reserved.resumedTaskId, stage: "impl" }), { status: 409 });
        checks.push(Promise.all([saved, edits, children, directEdit]).then(([disk]) => {
          assert.equal(disk.tickets[ticket.id].resumedLeadId, session.id);
          assert.equal(disk.tickets[ticket.id].resumedTaskId, reserved.resumedTaskId);
          assert.equal(retry.tasks.length, 0);
        }));
        checks.at(-1).then(() => acknowledge(true), () => acknowledge(false));
      };

      const [first, duplicate] = await Promise.all([
        retry.restartParkedTicket(ticket.id), retry.restartParkedTicket(ticket.id),
      ]);
      await Promise.all(checks);
      assert.equal(checks.length, 1, "the failed write must occur before launching a lead");
      assert.deepEqual(started, [first.leadId]);
      assert.deepEqual(first, duplicate);
      const reopened = new Store(root);
      await reopened.load();
      const fresh = open(reopened);
      fresh.start = () => assert.fail("a committed resume must not start another lead");
      assert.deepEqual(await fresh.restartParkedTicket(ticket.id), first);
      assert.equal((await fresh.setTask(first.leadId, { id: first.taskId, stage: "impl" })).stage, "impl");
      const recovered = [];
      fresh.send = (id, brief) => recovered.push({ id, brief });
      fresh.resumeInterrupted();
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].id, first.leadId);
      assert.ok(recovered[0].brief.includes(first.taskId));
      assert.ok(recovered[0].brief.includes("Continue after review"));
    });
  }
});

test("parking preserves ignored files and unreachable detached commits", async t => {
  for (const scenario of ["ignored file", "detached commit"]) {
    await t.test(scenario, async t => {
      const { hub, root, git } = await setup(t);
      hub.start = () => {};
      hub.dropDelayMs = 0;
      const [lead] = await hub.create({ items: [{ role: "lead" }] });
      const [child] = await hub.create({ items: [{ role: "impl", model: lead.model }], parent: lead.id });
      const localFile = join(child.cwd, "local-only.txt");
      let detached;
      if (scenario === "ignored file") {
        await writeFile(join(root, ".git", "info", "exclude"), "local-only.txt\n");
        await writeFile(localFile, "local work");
        assert.equal(git("-C", child.cwd, "status", "--porcelain"), "");
        assert.match(git("-C", child.cwd, "status", "--porcelain", "--ignored"), /!! local-only.txt/);
      } else {
        const childGit = (...args) => git("-C", child.cwd, ...args);
        childGit("switch", "-q", "--detach");
        childGit("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "detached");
        detached = childGit("rev-parse", "HEAD");
        assert.equal(git("branch", "--contains", detached), "");
      }

      const task = await hub.setTask(lead.id, { title: "Preserve local work" });
      const removals = [];
      const remove = hub.remove.bind(hub);
      t.mock.method(hub, "remove", (...args) => {
        const result = remove(...args);
        removals.push(result);
        return result;
      });
      const ticket = await hub.parkTask(task.id, { reason: "Pause" });
      const keepAlive = setTimeout(() => {}, 1000);
      try {
        await Promise.all(removals);
      } finally {
        clearTimeout(keepAlive);
      }

      assert.equal(ticket.status, "open");
      assert.equal(hub.sessions.length, 0);
      if (detached) {
        assert.ok(ticket.revisions.some(r => r.branch === null && r.sha === detached));
        assert.equal(git("-C", child.cwd, "rev-parse", "HEAD"), detached);
      } else {
        assert.equal(await readFile(localFile, "utf8"), "local work");
      }
    });
  }
});

test("park cleanup preserves ignored local files in nested dist directories", async t => {
  const { hub, root, git } = await setup(t);
  hub.start = () => {};
  hub.dropDelayMs = 0;
  const [lead] = await hub.create({ items: [{ role: "lead" }] });
  const task = await hub.setTask(lead.id, { title: "Preserve ignored fixtures" });
  await writeFile(join(root, ".git", "info", "exclude"), "fixtures/dist/\n");
  const dir = join(lead.cwd, "fixtures", "dist");
  await mkdir(dir, { recursive: true });
  const localFile = join(dir, "local-only.txt");
  await writeFile(localFile, "local work");
  assert.match(git("-C", lead.cwd, "status", "--porcelain", "--ignored=matching"), /!! fixtures\/dist\//);

  const remove = hub.remove.bind(hub);
  let removal;
  t.mock.method(hub, "remove", (...args) => (removal = remove(...args)));
  const ticket = await hub.parkTask(task.id, { reason: "Pause" });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await removal;
  } finally {
    clearTimeout(keepAlive);
  }

  assert.equal(ticket.status, "open");
  assert.equal(hub.get(lead.id), undefined);
  assert.equal(await readFile(localFile, "utf8"), "local work");
});

test("a dead lead can be parked and startup completes a committed park intent", async t => {
  const { hub, store, open, root, git } = await setup(t);
  const sha = git("rev-parse", "HEAD");
  const task = await hub.setTask("missing-lead", { title: "Old card", note: "Wait for review" });
  const parked = await hub.parkTask(task.id, {
    reason: "Legacy work", commonPrompt: "Continue the original work", revisions: [{ branch: "feat/old", sha }],
  });
  assert.equal(store.data.tickets[parked.id].commonPrompt, "Continue the original work");
  assert.deepEqual(parked.revisions, [{ branch: "feat/old", sha }]);

  store.data.tickets[parked.id].status = "parking";
  store.data.tasks[task.id] = task;
  await store.flush();
  const reopened = new Store(root);
  await reopened.load();
  const recovered = open(reopened);
  assert.equal(recovered.tasks.length, 0);
  assert.equal(recovered.tickets[0].status, "open");
  await reopened.close();
});

test("parking a card after its lead was removed uses the archived brief", async t => {
  const { hub, store, open, root } = await setup(t);
  hub.start = () => {};
  const [lead] = await hub.create({ items: [{ role: "lead" }], commonPrompt: "Finish the saved work", worktree: false });
  const task = await hub.setTask(lead.id, { title: "Removed lead" });
  await hub.remove(lead.id);
  await store.close();
  const reopened = new Store(root);
  await reopened.load();

  const parked = await open(reopened).parkTask(task.id, { reason: "Wait for the next review" });
  assert.equal(reopened.data.tickets[parked.id].commonPrompt, "Finish the saved work");
  assert.equal(reopened.data.parkLeads[lead.id], undefined);
});

test("parked free text is masked on disk and only Git commits survive as revisions", async t => {
  const { hub, store, root, git, open } = await setup(t);
  const synthetic = "0".repeat(40);
  const sha = git("rev-parse", "HEAD");
  const text = `Continue ${synthetic} and ${sha}`;
  const masked = "Continue [가림] and [가림]";
  hub.start = () => {};
  const [lead] = await hub.create({ items: [{ role: "lead" }], commonPrompt: text, worktree: false });
  const task = await hub.setTask(lead.id, { title: "Mask the handoff", stage: "blocked", blocked_reason: text, note: text });
  await hub.remove(lead.id);
  await store.flush();

  const archived = new Store(root);
  await archived.load();
  assert.equal(archived.data.parkLeads[lead.id].commonPrompt, masked);
  assert.equal(archived.data.tasks[task.id].blockedReason, masked);
  const parked = await open(archived).parkTask(task.id, {
    reason: text, revisions: [{ sha: synthetic }, { branch: "develop", sha: sha.slice(0, 12) }],
  });

  const raw = await readFile(archived.file, "utf8");
  assert.equal(raw.includes(synthetic), false);
  const reopened = new Store(root);
  await reopened.load();
  const saved = reopened.data.tickets[parked.id];
  assert.equal(saved.commonPrompt, masked);
  assert.equal(saved.reason, masked);
  assert.deepEqual(saved.revisions, [{ branch: "develop", sha }]);

  const fresh = open(reopened);
  const fallback = await fresh.setTask(null, { title: text, note: text });
  const next = await fresh.parkTask(fallback.id, { reason: text, commonPrompt: text });
  const persisted = JSON.parse(await readFile(reopened.file, "utf8")).tickets[next.id];
  for (const key of ["title", "note", "reason", "commonPrompt"]) assert.equal(persisted[key], masked, key);
});

test("parked notes redact an all-letter hex value adjacent to a separator on disk", async t => {
  const { hub, store, git } = await setup(t);
  const synthetic = "aBcDeF".repeat(6) + "abcd";
  const sha = git("rev-parse", "HEAD");
  const task = await hub.setTask(null, { title: "Mask a reference", note: `use ref=${synthetic}.` });
  const ticket = await hub.parkTask(task.id, {
    reason: "Pause", revisions: [{ sha: synthetic }, { branch: "develop", sha }],
  });

  const raw = await readFile(store.file, "utf8");
  const saved = JSON.parse(raw).tickets[ticket.id];
  assert.equal(saved.note, "use ref=[가림].");
  assert.equal(raw.includes(synthetic), false);
  assert.deepEqual(saved.revisions, [{ branch: "develop", sha }]);
});

test("reopening legacy parked state masks old free text and validates saved revision IDs", async t => {
  const { hub, store, git } = await setup(t);
  const sha = git("rev-parse", "HEAD");
  const synthetic = "0".repeat(40);
  const task = await hub.setTask(null, { title: "Legacy handoff" });
  const ticket = await hub.parkTask(task.id, { reason: "Pause" });
  const legacy = JSON.parse(await readFile(store.file, "utf8"));
  legacy.tickets[ticket.id].note = `Continue ${synthetic}`;
  legacy.tickets[ticket.id].revisions = [{ branch: null, sha: synthetic }, { branch: "develop", sha }];
  await writeFile(store.file, JSON.stringify(legacy));

  await store.load();
  assert.equal(store.data.tickets[ticket.id].note, "Continue [가림]");
  assert.deepEqual(store.data.tickets[ticket.id].revisions, [{ branch: "develop", sha }]);
  await store.flush();
  assert.equal((await readFile(store.file, "utf8")).includes(synthetic), false);
});
