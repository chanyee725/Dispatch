import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from '../../../server/app.js';
import { claimWorkspace } from '../../../server/lock.js';

const scratch = process.argv[2];
const projects = ['fixture-shell', 'fixture-target', 'fixture-other'].map(name => join(scratch, name));
const defaults = join(scratch, '.dispatch');
await mkdir(defaults);
await writeFile(join(defaults, 'drawing.json'), JSON.stringify({
  version: 1, prStatus: false, workspaces: projects.map(path => ({ path })),
}));

const instances = [];
function addSession(app, id) {
  const { hub, store } = app.ctx.modules.dispatch;
  const at = Date.now();
  const session = { id, name: id, role: 'impl', provider: 'claude', model: 'claude-sonnet-5-5',
    status: 'idle', cwd: app.ctx.workspaceDir, pending: [], usage: { input: 0, output: 0, cost: 0 }, createdAt: at, updatedAt: at };
  store.data.sessions[id] = session;
  return hub.publicSession(session);
}

for (const [index, root] of projects.entries()) {
  const workspaceDir = join(root, '.dispatch');
  await mkdir(workspaceDir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-qb', 'develop');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'init');
  const { lock } = await claimWorkspace(workspaceDir);
  const app = await createApp({ workspaceDir, projectMode: true, lock });
  const { hub, store } = app.ctx.modules.dispatch;
  const prefix = ['shell', 'target', 'other'][index];
  for (let n = 0; n < (index === 1 ? 15 : 1); n++) addSession(app, prefix + '-' + n);
  if (index === 1) {
    const at = Date.now();
    hub.rt('target-0').transcript = Array.from({ length: 180 }, (_, n) => ({
      id: n, at: at + n, kind: 'assistant', text: 'Synthetic conversation entry. '.repeat(200),
    }));
    for (let n = 0; n < 30; n++) {
      const id = 'card-' + n;
      store.data.tasks[id] = { id, title: 'Fixture board card ' + n, stage: 'impl', lead: null, owner: null, note: '', etaAt: null, stageAt: at + n, createdAt: at + n, updatedAt: at + n };
    }
  }
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = app.ctx.port;
  assert.ok(port > 1023 && ![4000, 4330, 36693].includes(port));
  await lock.setPort(port);
  await writeFile(join(workspaceDir, 'server.pid'), String(process.pid));
  await writeFile(join(workspaceDir, 'server.port'), String(port));
  instances.push({ app, lock, url: 'http://127.0.0.1:' + port });
}

process.on('message', async action => {
  const target = instances[1].app;
  if (action === 'disconnect') target.ctx.hub.closeAll();
  if (action === 'session') target.ctx.hub.broadcast('session', addSession(target, 'target-live'));
  if (action === 'stop') {
    for (const { app, lock } of instances) {
      await app.close();
      await lock.release();
    }
    process.disconnect();
  }
});
process.send(instances.map(({ url }) => url));
