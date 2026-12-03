import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../server/app.js';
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
  };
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
    const legacy = await local.hub.setTask(lead.id, { title: 'legacy UUID', owner: worker.id });
    assert.equal((await local.read(legacy.id)).owner, worker.name);
    assert.equal((await local.state()).tasks.find(task => task.id === legacy.id).owner, worker.name);
  });

  await t.test('a removed owner is no longer reported even on an existing card', async () => {
    const { id } = await local.write({ title: 'removed', lead: lead.id, owner: departed.name });
    await local.remove(departed.id);
    const state = await local.state();
    assert.ok(!state.sessions.some(session => session.id === departed.id));
    assert.equal(state.tasks.find(task => task.id === id).owner, null);
    assert.equal((await local.read(id)).owner, null);
    await local.write({ id, owner: departed.name, stage: 'impl' }, 409);
    assert.equal((await local.read(id)).stage, 'plan');
  });

  await t.test('a different server cannot supply a lead or an owner', async () => {
    assert.ok(!(await local.state()).sessions.some(session => session.id === foreignWorker.id));
    assert.ok((await remote.state()).sessions.some(session => session.id === foreignWorker.id));
    await local.write({ title: 'foreign lead', lead: foreignLead.id, owner: foreignWorker.id }, 409);
    // The fake rosters can generate the same names independently. Use a distinct foreign name here.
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
    assert.equal((await local.read(legacy.id)).owner, null);
  });
});
