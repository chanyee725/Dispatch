import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp, sendJson } from '../../server/app.js';
import * as dispatch from '../../server/dispatch/index.js';
import { claimWorkspace } from '../../server/lock.js';
import { UserDefaults } from '../../server/user-defaults.js';
import { fakeCliBin, fakeSpawner, until } from '../fixtures/fake-cli/index.mjs';

const DISPATCH_HEADERS = {
  'x-dispatch': '1',
  'x-dispatch-version': '',
  'x-dispatch-protocol': '',
  'x-dispatch-instance': '',
  'x-dispatch-source-instance': '',
};
const LOGIN_URL = 'https://login.example.invalid/fixture';
const PROVIDER_FIXTURE = {
  installed: true, connected: true, busy: true, url: LOGIN_URL,
  method: 'fixture-method', error: 'fixture-error', store: 'fixture-store',
};
const BOARD_WRITE = '/api/sessions/clear-done';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dispatch-project-connection-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const running = new Set();
  t.after(async () => {
    try {
      for (const app of running) await app.close();
      await rm(home, { recursive: true, force: true });
    } finally {
      process.env.HOME = previousHome;
    }
  });
  const publicDir = join(home, 'public');
  await mkdir(publicDir);
  await writeFile(join(publicDir, 'index.html'), '<!doctype html>');

  return async function start(name, {
    port = 0, identity, register = true, providerStatus,
    spawnCli = () => assert.fail('No agent CLI should start'),
  } = {}) {
    // Use only the existing built-in registry paths, under this test's HOME.
    const root = join(home, name === 'Dispatch' ? 'personal' : 'ws/physical-ai', name);
    const workspaceDir = join(root, '.dispatch');
    await mkdir(workspaceDir, { recursive: true });
    await rm(join(workspaceDir, 'server.port'), { force: true });
    await rm(join(workspaceDir, 'server.pid'), { force: true });
    if (!(await access(join(root, '.git')).then(() => true, () => false))) {
      execFileSync('git', ['-C', root, 'init', '-qb', 'develop']);
      execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '-qm', 'fixture']);
    }

    const { ok, lock } = await claimWorkspace(workspaceDir);
    assert.ok(ok);
    const moduleList = [{
      name: 'dispatch',
      async setup(ctx) {
        const mod = await dispatch.setup(ctx, {
          limitsFile: join(home, 'limits.json'),
          userDefaults: new UserDefaults(null),
          issues: async () => ({ ok: true, issues: [] }),
          ...(providerStatus && { providerStatus }),
          spawnCli,
        });
        if (identity !== undefined) {
          const index = mod.routes.findIndex(route => route.path instanceof RegExp && route.path.test('/api/projects'));
          const original = mod.routes[index];
          mod.routes[index] = { ...original, async handler(req, res, ctx, match, url) {
            if (url.searchParams.get('connection') !== '1') return original.handler(req, res, ctx, match, url);
            const [project] = await mod.projects();
            const reportedIdentity = identity?.(mod.connectionIdentity);
            sendJson(res, 200, { projects: [{ ...project, ...(reportedIdentity && { identity: reportedIdentity, pid: process.pid }) }] });
          } };
        }
        return mod;
      },
    }];
    const app = await createApp({ workspaceDir, projectMode: true, lock }, { publicDir, moduleList });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(port, '127.0.0.1', resolve);
    });
    const address = app.server.address();
    assert.equal(address.address, '127.0.0.1');
    assert.ok(![4000, 4330, 36693].includes(address.port));
    await lock.setPort(address.port);
    if (register) {
      await writeFile(join(workspaceDir, 'server.port'), String(address.port));
      await writeFile(join(workspaceDir, 'server.pid'), String(process.pid));
    }
    const base = `http://127.0.0.1:${address.port}`;
    const service = {
      app, base, port: address.port, workspaceDir,
      request: (path, options) => fetch(base + path, { ...options, redirect: 'error' }),
      async close() {
        await app.close();
        await lock.release();
        running.delete(service);
      },
    };
    running.add(service);
    return service;
  };
}

async function list(service) {
  const response = await service.request('/api/service-projects');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  return (await response.json()).projects;
}

async function connection(source, target) {
  const projects = await list(source);
  const local = projects.find(project => project.current);
  const peer = projects.find(project => project.port === target.port && !project.current);
  assert.ok(local?.identity, 'document server has a verified registration identity');
  assert.ok(peer?.identity, 'peer has a verified registration identity');
  assert.equal(peer.identity.version, local.identity.version);
  assert.equal(peer.identity.protocol, local.identity.protocol);
  assert.notEqual(peer.identity.instanceId, local.identity.instanceId);
  return {
    ...DISPATCH_HEADERS,
    origin: source.base,
    'x-dispatch-version': peer.identity.version,
    'x-dispatch-protocol': String(peer.identity.protocol),
    'x-dispatch-instance': peer.identity.instanceId,
    'x-dispatch-source-instance': local.identity.instanceId,
  };
}

function preflight(target, path, origin, method = 'GET', headers = Object.keys(DISPATCH_HEADERS)) {
  return target.request(path, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': method,
      'access-control-request-headers': headers.join(', '),
    },
  });
}

function assertCors(response, origin) {
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.ok(response.headers.get('vary')?.split(',').some(value => value.trim().toLowerCase() === 'origin'));
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
}

async function denied(responsePromise) {
  const response = await responsePromise;
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

test('the original document can list and select a peer registered after it loaded', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const page = await source.request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*;/);
  assert.equal((await list(source)).length, 1);
  const target = await start('sim-client');
  const headers = await connection(source, target);
  for (const origin of [source.base, `http://localhost:${source.port}`]) {
    const approved = await preflight(target, '/api/state', origin);
    assert.equal(approved.status, 204);
    assertCors(approved, origin);
    assert.equal(approved.headers.get('access-control-allow-methods'), 'GET');
    assert.deepEqual(approved.headers.get('access-control-allow-headers').split(',').map(name => name.trim()).sort(),
      Object.keys(DISPATCH_HEADERS).sort());
    const state = await target.request('/api/state', { headers: { ...headers, origin } });
    assert.equal(state.status, 200);
    assertCors(state, origin);
    assert.equal((await state.json()).project.name, 'sim-client');
  }

  const approved = await preflight(target, BOARD_WRITE, source.base, 'POST', [...Object.keys(DISPATCH_HEADERS), 'content-type']);
  assert.equal(approved.status, 204);
  assertCors(approved, source.base);
  target.app.ctx.modules.dispatch.store.data.sessions.finished = { id: 'finished', status: 'done' };
  await denied(target.request(BOARD_WRITE, { method: 'POST', headers: { ...headers, 'x-dispatch': '0' } }));
  assert.ok(target.app.ctx.modules.dispatch.store.data.sessions.finished);
  const written = await target.request(BOARD_WRITE, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(written.status, 200);
  assertCors(written, source.base);
  assert.deepEqual(await written.json(), { removed: 1 });
});

test('cross-origin authorization blocks invalid origins, missing headers, methods, and sensitive routes', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client');
  const unregistered = await start('sim-studio', { register: false });
  target.app.ctx.modules.dispatch.store.data.sessions.finished = { id: 'finished', status: 'done' };
  const foreign = { origin: 'https://example.invalid', 'x-dispatch': '1' };
  for (const [method, path] of [['GET', '/api/state'], ['POST', BOARD_WRITE]]) {
    await denied(target.request(path, { method, headers: foreign }));
  }
  const headers = await connection(source, target);
  const names = Object.keys(DISPATCH_HEADERS);
  for (const site of ['same-site', 'cross-site']) {
    await denied(target.request('/api/state', { headers: { 'sec-fetch-site': site } }));
  }
  for (const origin of [unregistered.base, 'https://example.invalid', 'null', `${source.base}/`,
    `http://127.1:${source.port}`, `https://localhost:${source.port}`]) {
    await denied(preflight(target, '/api/state', origin));
    await denied(target.request('/api/state', { headers: { ...headers, origin } }));
    await denied(target.request(BOARD_WRITE, { method: 'POST', headers: { ...headers, origin } }));
  }
  await denied(preflight(target, '/api/state', source.base, 'HEAD'));
  await denied(preflight(target, '/api/state', source.base, 'POST'));
  await denied(preflight(target, '/api/state', source.base, 'GET', [...names, 'x-extra']));
  await denied(preflight(target, '/api/state', source.base, 'GET', names.slice(1)));
  await denied(preflight(target, '/api/state', source.base, 'GET', [...names, 'authorization']));
  await denied(target.request('/api/state', { method: 'HEAD', headers }));
  for (const key of names) {
    const missing = { ...headers };
    delete missing[key];
    await denied(target.request('/api/state', { headers: missing }));
    await denied(target.request(BOARD_WRITE, { method: 'POST', headers: missing }));
  }
  for (const extra of [{ 'x-extra': '1' }, { cookie: 'fixture=1' }, { authorization: 'fixture' }]) {
    await denied(target.request('/api/state', { headers: { ...headers, ...extra } }));
  }

  for (const [method, path] of [
    ['GET', '/api/providers/accounts'], ['POST', '/api/providers/claude/login'],
    ['POST', '/api/providers/openai/key'], ['POST', '/api/providers/refresh'], ['POST', '/api/models/refresh'],
    ['GET', '/api/chats'], ['POST', '/api/settings'], ['GET', '/api/local-folders'],
    ['GET', '/api/user-defaults'], ['GET', '/api/service-projects'], ['GET', '/api/projects'],
    ['POST', '/api/workspaces/open'],
  ]) {
    await denied(preflight(target, path, source.base, method));
    await denied(target.request(path, { method, headers }));
  }
  assert.ok(target.app.ctx.modules.dispatch.store.data.sessions.finished);
  await rm(join(target.workspaceDir, 'server.pid'));
  await denied(preflight(target, '/api/state', source.base));
  await denied(target.request('/api/state', { headers }));
});

test('old and mismatched peers cannot connect, and a replacement cannot use an old handshake', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const first = await start('sim-client');
  const old = await start('sim-studio', { identity: null });
  const mismatch = await start('keeper2-bridge', { identity: identity => ({ ...identity, version: '0.0.0', protocol: 0 }) });
  const projects = await list(first);
  for (const service of [old, mismatch]) {
    const peer = projects.find(project => project.port === service.port);
    assert.ok(peer, 'legacy peers remain visible as metadata');
    assert.equal(peer.identity, undefined);
    await denied(preflight(first, '/api/state', service.base));
  }

  const headers = await connection(source, first);
  for (const [name, wrong] of [['x-dispatch-version', '0.0.0'], ['x-dispatch-protocol', '0'], ['x-dispatch-source-instance', headers['x-dispatch-instance']]]) {
    await denied(first.request('/api/state', { headers: { ...headers, [name]: wrong } }));
    await denied(first.request(BOARD_WRITE, { method: 'POST', headers: { ...headers, [name]: wrong } }));
  }
  await first.close();
  const replacement = await start('sim-client', { port: first.port });
  await denied(replacement.request('/api/state', { headers }));
  await denied(replacement.request(BOARD_WRITE, { method: 'POST', headers }));
  const refreshed = await connection(source, replacement);
  assert.equal((await replacement.request('/api/state', { headers: refreshed })).status, 200);
  await source.close();
  await start('Dispatch', { port: source.port });
  await denied(replacement.request('/api/state', { headers: refreshed }));
  await denied(replacement.request(BOARD_WRITE, { method: 'POST', headers: refreshed }));
});

test('cross-origin SSE requires actual identity headers and carries only board events', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client');
  const headers = await connection(source, target);
  target.app.ctx.hub.onAttach(sendTo => sendTo('user-defaults', { private: true }));
  assert.equal((await preflight(target, '/api/events', source.base)).status, 204);
  await denied(target.request('/api/events', { headers: { origin: source.base }, signal: AbortSignal.timeout(2_000) }));
  const response = await target.request('/api/events', { headers, signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, 200);
  assertCors(response, source.base);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder();
    let stream = '';
    while (!stream.includes('event: snapshot')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      stream += decoder.decode(value, { stream: true });
    }
    assert.match(stream, /: connected/);
    target.app.ctx.hub.broadcast('user-defaults', { private: true });
    target.app.ctx.hub.broadcast('tasks', []);
    while (!stream.includes('event: tasks')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      stream += decoder.decode(value, { stream: true });
    }
    assert.doesNotMatch(stream, /user-defaults/);
  } finally {
    await reader.cancel();
  }
});

async function snapshotOf(service, headers) {
  const response = await service.request('/api/state', { headers });
  assert.equal(response.status, 200);
  return response.json();
}

async function openStream(service, headers) {
  const response = await service.request('/api/events', { headers, signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async read() {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
      const boundary = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (frame.startsWith(':')) return { event: frame };
      const [event, data] = frame.split('\n');
      return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
    },
    close: () => reader.cancel(),
  };
}

async function readThrough(stream, event) {
  const frames = [];
  while (frames.at(-1)?.event !== event) {
    const frame = await stream.read();
    assert.ok(frame, `stream closed before ${event}`);
    frames.push(frame);
  }
  return frames;
}

test('remote HTTP and SSE snapshots only expose board data while local clients keep the full contract', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client', { providerStatus: async () => ({ gemini: PROVIDER_FIXTURE }) });
  const d = target.app.ctx.modules.dispatch;
  const headers = await connection(source, target);
  d.setEnabled('gemini', true);
  await d.refreshProviders();
  await d.updateSettings({
    guard: { five: 0.8, fable: 0.75, openai: { five: 0.7 } },
    team: { rotateLead: 20 },
    alerts: { workStartNotifications: true },
  });

  const localHeaders = { origin: target.base };
  const local = await snapshotOf(target, localHeaders);
  assert.ok(local.providers.gemini.url === LOGIN_URL);
  assert.equal(local.settings.team.rotateLead, 20);
  assert.equal(local.settings.workStartNotifications, true);
  assert.ok(local.project.path);
  assert.equal(local.settings.guard.openai.five, 0.7);
  assert.ok(local.limits.openai && local.limits.gemini);

  const expectedProvider = { gemini: { connected: true } };
  const expectedSettings = { guard: { enabled: true, five: 0.8, seven: 0.85 } };
  const fields = ['limits', 'models', 'perms', 'project', 'providers', 'roles', 'sessions', 'settings', 'tasks', 'tickets'];
  function checkRemote(state) {
    assert.deepEqual(Object.keys(state).sort(), fields);
    assert.ok(JSON.stringify(state.providers) === JSON.stringify(expectedProvider), 'remote provider data must contain only model availability');
    assert.deepEqual(state.project, { name: 'sim-client' });
    assert.deepEqual(state.settings, expectedSettings);
    assert.deepEqual(Object.keys(state.limits).sort(), ['fable', 'fableReset', 'five', 'fiveReset', 'seven', 'sevenReset']);
    for (const key of ['models', 'perms', 'roles', 'sessions', 'tasks', 'tickets']) assert.deepEqual(state[key], local[key]);
  }

  const remote = await openStream(target, headers);
  const sameOrigin = await openStream(target, localHeaders);
  try {
    await t.test('HTTP state', async () => checkRemote(await snapshotOf(target, headers)));
    const initial = (await readThrough(remote, 'snapshot')).at(-1);
    await t.test('initial SSE snapshot', () => checkRemote(initial.data));
    assert.deepEqual((await readThrough(sameOrigin, 'snapshot')).at(-1).data, local);
    const broadcast = target.app.ctx.hub.broadcast;
    broadcast('snapshot', local);
    broadcast('providers', local.providers);
    broadcast('settings', local.settings);
    broadcast('limits', { ...local.limits, private: true });
    broadcast('tasks', []);
    const remoteFrames = await readThrough(remote, 'tasks');
    const localFrames = await readThrough(sameOrigin, 'tasks');
    assert.deepEqual(remoteFrames.map(frame => frame.event), ['snapshot', 'providers', 'settings', 'limits', 'tasks']);
    const [snapshot, providers, settings, limits] = remoteFrames.map(frame => frame.data);
    await t.test('broadcast SSE data', () => {
      assert.ok(JSON.stringify(providers) === JSON.stringify(expectedProvider), 'remote provider event must contain only model availability');
      checkRemote(snapshot);
      assert.deepEqual(settings, expectedSettings);
      assert.deepEqual(limits, snapshot.limits);
    });
    assert.deepEqual(localFrames.slice(0, 4).map(frame => frame.data), [local, local.providers, local.settings, { ...local.limits, private: true }]);
  } finally {
    await Promise.all([remote.close(), sameOrigin.close()]);
  }
});

test('remote session summaries omit local-only fields across HTTP and SSE', async t => {
  const fake = fakeCliBin();
  t.after(() => fake.cleanup());
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client', {
    providerStatus: async () => ({ claude: PROVIDER_FIXTURE }),
    spawnCli: fakeSpawner(fake),
  });
  const d = target.app.ctx.modules.dispatch;
  const accountLabel = 'fixture-account-alias';
  const providerSessionId = 'fake-claude-session';
  d.hub.accountLabel = () => accountLabel;
  d.setEnabled('claude', true);
  await d.refreshProviders();

  const headers = await connection(source, target);
  const localHeaders = { origin: target.base, 'x-dispatch': '1' };
  async function create(requestHeaders) {
    const response = await target.request('/api/sessions', {
      method: 'POST',
      headers: { ...requestHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ role: 'impl', resume: providerSessionId }], worktree: false }),
    });
    assert.equal(response.status, 200);
    const { sessions: [session] } = await response.json();
    await until(() => d.hub.get(session.id)?.status === 'idle');
    return session;
  }

  const created = await create(localHeaders);
  const { id } = created;
  const privateFields = ['cwd', 'accountLabel', 'providerSessionId'];
  const checkLocal = session => {
    assert.equal(session.cwd, d.projectRoot);
    assert.equal(session.accountLabel, accountLabel);
    assert.equal(session.providerSessionId, providerSessionId);
    assert.equal(typeof session.prompt, 'string');
  };
  function checkRemote(session, expectedId, state) {
    assert.deepEqual(privateFields.filter(key => Object.hasOwn(session, key)), []);
    assert.equal(Object.hasOwn(session, 'prompt'), false);
    assert.equal(Object.hasOwn(session, 'last'), false);
    assert.equal(session.id, expectedId);
    assert.equal(session.state, state);
    assert.equal(session.role, 'impl');
    assert.equal(session.provider, 'claude');
    assert.equal(typeof session.name, 'string');
    assert.deepEqual(session.pending, []);
    assert.equal(typeof session.usage.input, 'number');
  }

  checkLocal(created);
  const local = (await snapshotOf(target, localHeaders)).sessions.find(s => s.id === id);
  checkLocal(local);
  await t.test('HTTP state', async () => {
    const remote = (await snapshotOf(target, headers)).sessions.find(s => s.id === id);
    checkRemote(remote, id, 'resting');
  });

  const remote = await openStream(target, headers);
  const sameOrigin = await openStream(target, localHeaders);
  try {
    const [remoteInitial, localInitial] = await Promise.all([
      readThrough(remote, 'snapshot'), readThrough(sameOrigin, 'snapshot'),
    ]);
    checkLocal(localInitial.at(-1).data.sessions.find(s => s.id === id));
    await t.test('initial SSE snapshot', () => {
      checkRemote(remoteInitial.at(-1).data.sessions.find(s => s.id === id), id, 'resting');
    });
    await t.test('broadcast SSE snapshot', async () => {
      target.app.ctx.hub.broadcast('snapshot', await snapshotOf(target, localHeaders));
      const frames = await readThrough(remote, 'snapshot');
      checkRemote(frames.at(-1).data.sessions.find(s => s.id === id), id, 'resting');
    });
    await t.test('SSE session update', async () => {
      d.hub.touch(d.hub.get(id), { task: 'fixture task' });
      const [updates, localUpdates] = await Promise.all([
        readThrough(remote, 'session'), readThrough(sameOrigin, 'session'),
      ]);
      const update = updates.at(-1).data;
      checkLocal(localUpdates.at(-1).data);
      checkRemote(update, id, 'resting');
      assert.equal(update.task, 'fixture task');
    });
  } finally {
    await Promise.all([remote.close(), sameOrigin.close()]);
  }

  for (const detail of ['messages', 'live']) {
    await t.test('HTTP session ' + detail, async () => {
      const url = `/api/sessions/${id}/${detail}`;
      const [localResponse, remoteResponse] = await Promise.all([
        target.request(url, { headers: localHeaders }), target.request(url, { headers }),
      ]);
      assert.equal(localResponse.status, 200);
      assert.equal(remoteResponse.status, 200);
      const localDetail = await localResponse.json();
      const remoteDetail = await remoteResponse.json();
      checkLocal(localDetail.session);
      checkRemote(remoteDetail.session, id, 'resting');
      assert.deepEqual(remoteDetail[detail], localDetail[detail]);
    });
  }
  await t.test('HTTP session creation', async () => {
    const session = await create(headers);
    checkRemote(session, d.hub.sessions.at(-1).id, 'working');
  });
});

test('an open remote SSE ends before sending data after the source loses its registration', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client');
  const remote = await openStream(target, await connection(source, target));
  const local = await openStream(target, { origin: target.base });
  try {
    await Promise.all([readThrough(remote, 'snapshot'), readThrough(local, 'snapshot')]);
    await rm(join(source.workspaceDir, 'server.pid'));
    target.app.ctx.hub.broadcast('tasks', []);
    await readThrough(local, 'tasks');
    assert.ok(await remote.read() === null, 'revoked stream must end before sending the next event');
    assert.equal(target.app.ctx.hub.size, 1);
  } finally {
    await Promise.all([remote.close(), local.close()]);
  }
});

test('an idle remote SSE ends at heartbeat after the source instance is replaced on the same port', async t => {
  const start = await fixture(t);
  const source = await start('Dispatch');
  const target = await start('sim-client');
  const headers = await connection(source, target);
  const schedule = t.mock.method(globalThis, 'setInterval');
  const remote = await openStream(target, headers);
  try {
    const heartbeat = schedule.mock.calls.find(call => call.arguments[1] === 25_000)?.arguments[0];
    schedule.mock.restore();
    assert.equal(typeof heartbeat, 'function');
    await readThrough(remote, 'snapshot');
    heartbeat();
    assert.deepEqual(await remote.read(), { event: ': ping' });

    await source.close();
    const replacement = await start('Dispatch', { port: source.port });
    const current = await connection(replacement, target);
    assert.notEqual(current['x-dispatch-source-instance'], headers['x-dispatch-source-instance']);
    heartbeat();
    assert.ok(await remote.read() === null, 'replaced source must end an otherwise idle stream');
    assert.equal(target.app.ctx.hub.size, 0);
  } finally {
    await remote.close();
  }
});

test('same-origin and origin-less clients still use the existing write gate', async t => {
  const start = await fixture(t);
  const target = await start('sim-client');
  for (const headers of [{ origin: target.base }, { 'sec-fetch-site': 'same-origin' }, {}]) {
    await denied(target.request(BOARD_WRITE, { method: 'POST', headers }));
    for (const marker of ['x-drawing', 'x-dispatch']) {
      const ok = await target.request(BOARD_WRITE, { method: 'POST', headers: { ...headers, [marker]: '1' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('access-control-allow-origin'), null);
    }
  }
});
