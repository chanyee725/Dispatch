import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../server/app.js';
import { diskView } from '../../server/dispatch/dispatch-store.js';
import { Hub } from '../../server/dispatch/hub.js';
import * as dispatch from '../../server/dispatch/index.js';
import * as workspace from '../../server/workspace/index.js';
import { fakeCliBin, fakeSpawner, until } from '../fixtures/fake-cli/index.mjs';

async function start(t) {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-task-assignment-'));
  const fake = fakeCliBin();
  let app;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      fake.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const git = (...args) => execFileSync('git', [
    '-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', ...args,
  ]);
  git('init', '-q', '-b', 'develop');
  git('commit', '-qm', 'init', '--allow-empty');
  const ws = join(root, 'workspace');
  mkdirSync(join(ws, 'alpha'), { recursive: true });
  mkdirSync(join(ws, 'beta'));
  const provider = { installed: true, connected: true, busy: false, url: null, error: null };
  const deps = {
    limitsFile: join(root, 'limits.json'),
    providerStatus: async () => ({ claude: provider }),
    spawnCli: fakeSpawner(fake),
  };
  app = await createApp({ workspaceDir: ws }, {
    publicDir: root,
    moduleList: [
      { name: 'workspace', setup: workspace.setup },
      { name: 'dispatch', setup: ctx => dispatch.setup(ctx, deps) },
    ],
  });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;
  assert.ok(port !== 4000 && port !== 4330);
  const hub = app.ctx.modules.dispatch.hub;
  async function call(method, path, payload, expectedStatus = 200) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-dispatch': '1' },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(body));
    return body;
  }
  assert.equal((await call('POST', '/api/providers/claude/login')).connected, true);
  const session = async (role, parent = null, folder = 'alpha') => {
    const { sessions: [created] } = await call('POST', '/api/sessions', {
      items: [{ role, task: 'fixture' }], parent, folder, worktree: false,
    });
    await until(() => hub.get(created.id)?.status === 'idle', 10_000);
    return created;
  };
  const tasks = async () => (await call('GET', '/api/tasks')).tasks;
  return {
    hub, session, tasks,
    write: (payload, status) => call('POST', '/api/tasks', payload, status),
    read: async id => (await tasks()).find(task => task.id === id),
    state: () => call('GET', '/api/state'),
    summary: () => call('GET', '/api/agents/summary?pr=0'),
    remove: id => call('POST', `/api/sessions/${id}/remove`, {}),
    handoff: (id, fromLead, toLead) => call('POST', `/api/tasks/${id}/handoff`, { fromLead, toLead }),
    events: signal => fetch(`http://127.0.0.1:${port}/api/events`, { signal }),
  };
}

async function* boardEvents(response) {
  const stream = (await response).body.pipeThrough(new TextDecoderStream());
  let buffer = '';
  for await (const chunk of stream) {
    buffer += chunk;
    for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const match = /^event: (snapshot|tasks)\ndata: (.+)$/m.exec(event);
      if (match) yield [match[1], JSON.parse(match[2])];
    }
  }
}

test('task assignment stays within live sessions on this server, project and team', async t => {
  const local = await start(t);
  const remote = await start(t);
  const lead = await local.session('lead');
  const otherLead = await local.session('lead');
  const worker = await local.session('impl', lead.id);
  const departed = await local.session('impl', lead.id);
  const foreignLead = await remote.session('lead');
  const foreignWorker = await remote.session('impl', foreignLead.id);

  await t.test('UUID, plain name and legacy role suffix resolve to the same live owner', async () => {
    const created = await local.write({ title: 'valid', lead: lead.id, owner: worker.id });
    assert.equal(created.owner, worker.name);
    assert.equal(local.hub.ownerSession(created)?.id, worker.id);
    for (const owner of [worker.name, `${worker.name}(구현자)`]) {
      assert.equal((await local.write({ id: created.id, owner })).owner, worker.name);
    }
    assert.equal((await local.write({ id: created.id, stage: 'impl' })).owner, worker.name);
    assert.equal((await local.read(created.id)).owner, worker.name);
    assert.equal((await local.summary()).leads.flatMap(item => item.tasks).find(task => task.title === 'valid').owner, worker.name);
    const legacy = await local.hub.setTask(lead.id, { title: 'legacy UUID' });
    legacy.owner = worker.id;
    assert.equal(local.hub.ownerSession(legacy)?.id, worker.id);
    assert.equal((await local.read(legacy.id)).owner, worker.name);
    assert.equal((await local.state()).tasks.find(task => task.id === legacy.id).owner, worker.name);
  });

  await t.test('a removed owner disappears from the board and cannot be replaced by a reused name', async t => {
    const { id } = await local.write({ title: 'removed', lead: lead.id, owner: departed.name });
    const controller = new AbortController();
    t.after(() => controller.abort());
    const events = boardEvents(local.events(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])));
    const [kind, snapshot] = (await events.next()).value;
    assert.equal(kind, 'snapshot');
    assert.equal(snapshot.tasks.find(task => task.id === id).owner, departed.name);
    await local.remove(departed.id);
    const [update, tasks] = (await events.next()).value;
    assert.equal(update, 'tasks');
    assert.equal(tasks.find(task => task.id === id).owner, null);
    assert.equal(tasks.find(task => task.id === id).ownerEnded, true);
    const state = await local.state();
    assert.ok(!state.sessions.some(session => session.id === departed.id));
    assert.equal(state.tasks.find(task => task.id === id).owner, null);
    assert.equal(state.tasks.find(task => task.id === id).ownerEnded, true);
    assert.equal((await local.read(id)).owner, null);
    assert.equal((await local.read(id)).ownerEnded, true);
    await local.write({ id, owner: departed.id, stage: 'impl' }, 409);
    assert.equal((await local.read(id)).stage, 'plan');
    const replacement = await local.session('impl', lead.id);
    local.hub.get(replacement.id).name = departed.name;
    assert.equal(local.hub.ownerSession(local.hub.store.data.tasks[id]), null);
    assert.equal((await local.read(id)).owner, null);
  });

  await t.test('a retained task exposes its surviving owner for chat after the lead is removed', async () => {
    const retiredLead = await local.session('lead');
    const survivor = await local.session('impl', retiredLead.id);
    const task = await local.write({ title: 'retained owner', lead: retiredLead.id, owner: survivor.id });
    await local.remove(retiredLead.id);
    assert.equal(local.hub.ownerSession(local.hub.store.data.tasks[task.id]), null);
    assert.equal((await local.read(task.id)).ownerId, survivor.id);
    assert.equal((await local.state()).tasks.find(card => card.id === task.id).owner, survivor.name);
  });

  await t.test('a different server cannot supply a lead or an owner', async () => {
    assert.ok(!(await local.state()).sessions.some(session => session.id === foreignWorker.id));
    assert.ok((await remote.state()).sessions.some(session => session.id === foreignWorker.id));
    remote.hub.get(foreignWorker.id).name = worker.name;
    await local.write({ title: 'foreign lead', lead: foreignLead.id, owner: worker.name }, 409);
    remote.hub.get(foreignWorker.id).name = 'ForeignFixture';
    for (const owner of [foreignWorker.id, 'ForeignFixture']) {
      await local.write({ title: 'foreign owner', lead: lead.id, owner }, 409);
    }
    assert.ok(!(await local.tasks()).some(task => task.title.startsWith('foreign')));
  });

  await t.test('a different local lead cannot claim the owner or update the actual lead’s card', async () => {
    await local.write({ title: 'mismatched', lead: otherLead.id, owner: worker.name }, 409);
    assert.ok(!(await local.tasks()).some(task => task.title === 'mismatched'));
    const { id } = await local.write({ title: 'correct lead', lead: lead.id, owner: worker.name });
    await local.write({ id, lead: otherLead.id, stage: 'impl' }, 409);
    const updated = await local.write({ id, lead: lead.id, stage: 'impl' });
    assert.deepEqual([updated.lead, updated.owner, updated.stage], [lead.id, worker.name, 'impl']);

    const legacy = await local.hub.setTask(otherLead.id, { title: 'legacy mismatched' });
    legacy.owner = worker.name;
    const projected = (await local.state()).tasks.find(task => task.id === legacy.id);
    assert.deepEqual([projected.lead, projected.owner], [null, null]);
    assert.equal(local.hub.ownerSession(legacy), null);
    const transferred = await local.handoff(legacy.id, otherLead.id, lead.id);
    assert.equal(transferred.lead, lead.id);
    assert.equal((await local.write({ id: legacy.id, lead: lead.id, stage: 'impl' })).owner, worker.name);
  });

  await t.test('cross-project owners and ambiguous legacy names do not resolve', async () => {
    const betaWorker = await local.session('impl', lead.id, 'beta');
    await local.write({ title: 'other project', lead: lead.id, owner: betaWorker.name }, 409);
    const cross = await local.hub.setTask(lead.id, { title: 'legacy other project', owner: betaWorker.name });
    assert.equal((await local.read(cross.id)).owner, null);

    const duplicate = await local.session('impl', lead.id);
    local.hub.get(duplicate.id).name = worker.name;
    await local.write({ title: 'duplicate', lead: lead.id, owner: worker.name }, 409);
    const legacy = await local.hub.setTask(lead.id, { title: 'legacy duplicate', owner: worker.name });
    assert.equal(local.hub.ownerSession(legacy), null);
    assert.equal((await local.read(legacy.id)).owner, null);
    const exact = await local.write({ title: 'explicit duplicate ID', lead: lead.id, owner: duplicate.id });
    assert.equal(local.hub.ownerSession(exact)?.id, duplicate.id);
  });

  await t.test('startup pins saved assignments and retains conflicting cards for explicit handoff', async () => {
    const saved = await local.hub.setTask(lead.id, { title: 'saved UUID' });
    const stale = await local.hub.setTask(lead.id, { title: 'saved missing name' });
    const wrong = await local.hub.setTask(otherLead.id, { title: 'saved mismatch' });
    saved.lead = lead.name;
    saved.owner = worker.id;
    stale.owner = 'MissingFixture';
    wrong.owner = worker.id;
    const store = { data: structuredClone(diskView(local.hub.store.data)), save() {} };
    const restarted = new Hub({ root: local.hub.root, store, limits: new EventEmitter() });
    const read = id => restarted.publicTasks().find(task => task.id === id);

    assert.equal(read(saved.id).owner, worker.name);
    assert.equal(read(saved.id).lead, lead.id);
    assert.equal(store.data.tasks[saved.id].ownerId, worker.id);
    assert.equal(store.data.tasks[stale.id].ownerId, null);
    restarted.get(worker.id).name = 'MissingFixture';
    assert.equal(read(stale.id).owner, null);

    assert.equal(store.data.tasks[wrong.id].lead, otherLead.id);
    assert.deepEqual([read(wrong.id).lead, read(wrong.id).owner], [null, null]);
    restarted.handoffTask(wrong.id, { fromLead: otherLead.id, toLead: lead.id });
    assert.equal(restarted.ownerSession(store.data.tasks[wrong.id])?.id, worker.id);
    assert.equal(read(wrong.id).lead, lead.id);
  });

  await t.test('an explicit session rotation carries the pinned assignment to the replacement', async () => {
    const card = await local.write({ title: 'rotated owner', lead: lead.id, owner: worker.id });
    const replacement = local.hub.replaceSession(local.hub.get(worker.id), { text: 'fixture' });
    assert.ok(replacement);
    await until(() => local.hub.get(replacement.id)?.status === 'idle', 10_000);
    assert.equal(local.hub.get(worker.id), undefined);
    assert.equal(local.hub.ownerSession(local.hub.store.data.tasks[card.id])?.id, replacement.id);
    assert.equal((await local.read(card.id)).owner, replacement.name);
  });
});

test('usage-limit tickets keep conflicting cards while HTTP and SSE hide their assignment', async t => {
  const local = await start(t);
  const { hub } = local;
  const lead = await local.session('lead');
  const other = await local.session('lead');
  const worker = await local.session('impl', other.id);
  const control = await local.write({ title: 'control', lead: lead.id });
  const conflict = await hub.setTask(lead.id, { title: 'conflict' });
  conflict.owner = worker.name;

  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = boardEvents(local.events(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])));
  const assignment = cards => {
    const { lead, owner } = cards.find(task => task.id === conflict.id);
    return [lead, owner];
  };
  const [initial, snapshot] = (await events.next()).value;
  assert.equal(initial, 'snapshot');
  assert.deepEqual(assignment(snapshot.tasks), [null, null]);
  assert.deepEqual(assignment((await local.state()).tasks), [null, null]);
  assert.deepEqual(assignment(await local.tasks()), [null, null]);
  const summaryTitles = (await local.summary()).leads.flatMap(item => item.tasks.map(task => task.title));
  assert.deepEqual(summaryTitles, ['control']);
  await local.write({ id: control.id, stage: 'impl' });
  const [update, tasks] = (await events.next()).value;
  assert.equal(update, 'tasks');
  assert.deepEqual(assignment(tasks), [null, null]);
  assert.equal(tasks.find(task => task.id === control.id).stage, 'impl');

  hub.limitHit = () => ({ key: 'five:fixture', reason: 'fixture', resetAt: Date.now() + 60_000 });
  hub.checkTickets();
  const ticket = hub.tickets.find(item => item.lead === lead.id);
  assert.deepEqual(ticket.items.map(item => item.title), ['control', 'conflict']);
  assert.equal(hub.tasks.find(task => task.id === conflict.id), conflict);
  assert.equal(conflict.lead, lead.id);
});

test('prior SHA reviews retain their card after the assigned session is removed', async t => {
  const local = await start(t);
  const { hub } = local;
  const lead = await local.session('lead');
  const worker = await local.session('impl', lead.id);
  const reviewer = await local.session('review', lead.id);
  const prior = 'a'.repeat(40);
  const { id } = await local.write({ title: 'review card', lead: lead.id, owner: worker.id, stage: 'review', commit: prior });
  await local.write({ id, commit: 'b'.repeat(40) });

  hub.rt(lead.id).leadInboxHeld = true;
  const reviewerRuntime = hub.rt(reviewer.id);
  const report = () => {
    reviewerRuntime.lastText = prior + ' — must-fix 있음';
    hub.reportToParent(hub.get(reviewer.id));
    const review = reviewerRuntime.pendingReports.at(-1)?.review;
    return [review?.taskId, review?.commit];
  };
  assert.deepEqual(report(), [id, prior]);
  await local.remove(worker.id);
  assert.equal((await local.read(id)).owner, null);
  assert.deepEqual(report(), [id, prior]);
  assert.equal(hub.tasks.find(task => task.id === id), hub.store.data.tasks[id]);
});
