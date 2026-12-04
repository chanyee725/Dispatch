import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, projectsApi } from '../../web/src/api.ts';
import { api as boardApi } from '../../web/src/dispatch/store.ts';
import type { BoardSnapshot } from '../../web/src/dispatch/types.ts';
import { clearChats } from '../../web/src/shell/chatHistory.ts';
import { createProjectPicker, createProjectTransport, projectTransport, serviceAddress, serviceProjects, verifyProject } from '../../web/src/lib/projectTransport.ts';

const shell = 'http://localhost:4101';
const identity = (n: number) => ({ version: '1.2.3', protocol: 1, instanceId: `12345678-abcd-4321-9234-123456789ab${n}` });
const local = { name: 'shell', port: 4101, current: true, identity: identity(1) };
const peer = { name: 'peer', port: 4102, current: false, identity: identity(2) };
const other = { name: 'other', port: 4103, current: false, identity: identity(3) };
const snapshot = {
  project: { name: 'peer' }, sessions: [], tasks: [], tickets: [],
  roles: [], perms: [], models: [], providers: {}, limits: {}, settings: { guard: {} },
} as BoardSnapshot;
const remote = { origin: 'http://localhost:4102', target: peer.identity, source: local.identity };

test('project destinations use only integer registry ports and supported shell loopback hostnames', () => {
  assert.equal(serviceAddress(shell, peer), 'http://localhost:4102/#board');
  assert.equal(serviceAddress('http://127.0.0.1:4101', peer), 'http://127.0.0.1:4102/#board');
  assert.equal(serviceAddress('http://[::1]:4101', peer), null);
  assert.equal(serviceAddress('https://localhost:4101', peer), null);
  assert.equal(serviceAddress('http://example.test:4101', peer), null);
  assert.equal(serviceAddress(shell, { ...peer, port: 65536 }), null);
  assert.equal(serviceAddress(shell, { ...local, port: peer.port }), null);
  assert.deepEqual(serviceProjects({ projects: [peer, peer, local, { ...other, port: '4103' }] }).map(p => p.port), [local.port]);
  const [valid, legacy, invalid] = serviceProjects({ projects: [local, { ...peer, identity: undefined }, { ...other, identity: {} }] });
  assert.deepEqual(valid.identity, local.identity);
  assert.equal(legacy.identity, undefined);
  assert.equal(invalid.identity, null);
});

test('project summaries preserve valid waiting counts and accept older peers', () => {
  for (const [reported, expected] of [[0, 0], [3, 3], [undefined, null], [-1, null], [1.5, null], ['3', null]]) {
    const [project] = serviceProjects({ projects: [{ ...peer, waitingCount: reported }] });
    assert.equal(project.waitingCount, expected);
  }
});

test('unknown, superseded and replaced registrations cannot change the selection', async () => {
  let registry = [local, peer, other];
  const handshakes = new Map<string, (value: BoardSnapshot | null) => void>();
  const picker = createProjectPicker(shell, () => registry, ({ target }) => new Promise(resolve => handshakes.set(target.instanceId, resolve)));
  assert.deepEqual(await picker.pick(9999), { kind: 'ignored' });
  const first = picker.pick(peer.port);
  const second = picker.pick(other.port);
  handshakes.get(peer.identity.instanceId)?.(snapshot);
  assert.deepEqual(await first, { kind: 'ignored' });
  registry = [local, peer, { ...other, identity: identity(4) }];
  handshakes.get(other.identity.instanceId)?.(snapshot);
  assert.deepEqual(await second, { kind: 'unavailable', href: 'http://localhost:4103/#board' });
  assert.deepEqual(await picker.pick(local.port), { kind: 'selected', remote: null });
});

test('legacy and unavailable peers keep the selection and return their verified registry link', async () => {
  let checked = 0;
  const picker = createProjectPicker(shell, () => [local, { ...peer, identity: undefined }, other],
    async () => { checked++; throw new Error('offline'); });
  assert.deepEqual(await picker.pick(peer.port), { kind: 'incompatible', href: 'http://localhost:4102/#board' });
  assert.deepEqual(await picker.pick(other.port), { kind: 'unavailable', href: 'http://localhost:4103/#board' });
  assert.equal(checked, 1, 'a legacy peer is never contacted from the browser');
});

test('only the active scope can send project requests and remote routing keeps only contract headers', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const transport = createProjectTransport(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{}');
  });
  const old = transport.scope();
  await old.fetch('/api/state');
  transport.activate(remote);
  await assert.rejects(old.fetch('/api/sessions/one/kill', { method: 'POST' }), { name: 'AbortError' });
  await transport.scope().fetch('/api/sessions/one/message', {
    method: 'POST', body: JSON.stringify({ text: 'fixture' }), headers: { 'x-drawing': '1', 'x-drawing-client': 'app' },
  });
  await transport.shellFetch('/api/service-projects');
  await assert.rejects(transport.scope().fetch('/api/../api/providers/accounts'), TypeError);
  await assert.rejects(transport.scope().fetch('/api/workspace/pr-tracking', { method: 'POST' }), TypeError);
  await assert.rejects(transport.scope().fetch('/api/settings', { method: 'POST' }), TypeError);
  await assert.rejects(transport.scope().fetch('http://localhost:4103/api/state'), TypeError);
  assert.deepEqual(calls.map(({ url }) => url), ['/api/state', 'http://localhost:4102/api/sessions/one/message', '/api/service-projects']);
  assert.equal(calls[1].init?.credentials, 'omit');
  assert.equal(calls[1].init?.redirect, 'error');
  assert.deepEqual(Object.fromEntries(new Headers(calls[1].init?.headers)), {
    'content-type': 'application/json',
    'x-dispatch': '1',
    'x-dispatch-version': '1.2.3',
    'x-dispatch-protocol': '1',
    'x-dispatch-instance': remote.target.instanceId,
    'x-dispatch-source-instance': remote.source.instanceId,
  });
});

test('the protected state read must accept both instances and return board data before selection', async (t) => {
  let requested = 0;
  let response = () => Response.json(snapshot);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://localhost:4102/api/state');
    assert.equal(init?.method, 'GET');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-dispatch-instance'), peer.identity.instanceId);
    assert.equal(headers.get('x-dispatch-source-instance'), local.identity.instanceId);
    requested++;
    return response();
  });
  const pick = (destination = peer) => createProjectPicker(shell, () => [local, destination], verifyProject).pick(peer.port);
  assert.deepEqual(await pick(), { kind: 'selected', remote, snapshot });
  response = () => Response.json({ sessions: [] }, { status: 403 });
  assert.equal((await pick()).kind, 'unavailable');
  response = () => Response.json({ sessions: [] });
  assert.equal((await pick()).kind, 'unavailable');
  assert.equal((await pick({ ...peer, identity: { ...peer.identity, version: '1.0.0' } })).kind, 'incompatible');
  assert.equal(requested, 3);
});

test('a fetch that resolves after its scope was left cannot publish a response', async () => {
  let respond: (response: Response) => void = () => {};
  const transport = createProjectTransport(() => new Promise(resolve => { respond = resolve; }));
  const response = transport.scope().fetch('/api/state');
  transport.activate(null);
  respond(Response.json({ project: 'old' }));
  await assert.rejects(response, { name: 'AbortError' });
});

test('body APIs switch projects while shell metadata, theme and history stay on the shell', async (t) => {
  const calls: { url: string; method?: string; instance?: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), method: init?.method, instance: new Headers(init?.headers).get('x-dispatch-instance') });
    return Response.json({ projects: [], removed: 0 });
  });
  projectTransport.activate(remote);
  t.after(() => projectTransport.activate(null));
  await projectsApi.projects();
  await boardApi('POST', '/api/sessions/clear-done');
  await api.shellInfo();
  await api.setUserDefaults({ theme: 'dark' });
  await clearChats();
  assert.deepEqual(calls, [
    { url: 'http://localhost:4102/api/workspace/projects', method: 'GET', instance: remote.target.instanceId },
    { url: 'http://localhost:4102/api/sessions/clear-done', method: 'POST', instance: remote.target.instanceId },
    { url: '/api/info', method: 'GET', instance: null },
    { url: '/api/user-defaults', method: 'POST', instance: null },
    { url: '/api/chats', method: 'DELETE', instance: null },
  ]);
});

test('a dispatched write completes at its captured server while the new project handles new writes', async () => {
  const finished: string[] = [];
  const requests: { url: string; signal?: AbortSignal | null; finish: () => void }[] = [];
  const transport = createProjectTransport((url, init) => new Promise((resolve, reject) => {
    const path = String(url);
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    requests.push({
      url: path, signal: init?.signal,
      finish: () => { finished.push(path); resolve(Response.json({ ok: true })); },
    });
  }));
  const localScope = transport.scope();
  const oldWrite = localScope.fetch('/api/sessions/one/message', { method: 'POST', body: '{}' });
  const obsolete = assert.rejects(oldWrite, { name: 'AbortError' });
  const nextScope = transport.activate(remote);
  assert.equal(requests[0].signal?.aborted ?? false, false, 'switching must not abort an in-flight POST');
  await assert.rejects(localScope.fetch('/api/sessions/one/kill', { method: 'POST' }), { name: 'AbortError' });
  const newWrite = nextScope.fetch('/api/sessions/two/message', { method: 'POST', body: '{}' });
  requests[0].finish();
  requests[1].finish();
  await obsolete;
  assert.deepEqual(await (await newWrite).json(), { ok: true });
  assert.deepEqual(finished, ['/api/sessions/one/message', 'http://localhost:4102/api/sessions/two/message']);
});
