import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, projectsApi } from '../../web/src/api.ts';
import { clearChats } from '../../web/src/shell/chatHistory.ts';
import { createProjectPicker, createProjectTransport, serviceAddress, serviceProjects, verifyProject, projectTransport, type ServiceProject } from '../../web/src/lib/projectTransport.ts';

const shell = 'http://localhost:4101';
const local = { name: 'shell', port: 4101, current: true, instanceId: 'local' };
const peer = { name: 'peer', port: 4102, current: false, instanceId: 'peer' };
const other = { name: 'other', port: 4103, current: false, instanceId: 'other' };

test('project destinations use only integer registry ports and the shell loopback hostname', () => {
  assert.equal(serviceAddress(shell, peer), 'http://localhost:4102/#board');
  assert.equal(serviceAddress('http://[::1]:4101', peer), 'http://[::1]:4102/#board');
  assert.equal(serviceAddress('https://localhost:4101', peer), null);
  assert.equal(serviceAddress('http://example.test:4101', peer), null);
  assert.equal(serviceAddress(shell, { ...peer, port: 65536 }), null);
  assert.equal(serviceAddress(shell, { ...local, port: peer.port }), null);
  assert.deepEqual(serviceProjects({ projects: [peer, peer, local, { ...other, port: '4103' }] }).map(p => p.port), [local.port]);
});

test('unknown, superseded and replaced registrations cannot change the selection', async () => {
  let registry = [local, peer, other];
  const verify = new Map<number, (value: 'verified') => void>();
  const picker = createProjectPicker(shell, () => registry, (project) => new Promise(resolve => verify.set(project.port, resolve)));
  assert.deepEqual(await picker.pick(9999), { kind: 'ignored' });
  const first = picker.pick(peer.port);
  const second = picker.pick(other.port);
  verify.get(peer.port)?.('verified');
  assert.deepEqual(await first, { kind: 'ignored' });
  registry = [local, peer, { ...other, instanceId: 'replacement' }];
  verify.get(other.port)?.('verified');
  assert.deepEqual(await second, { kind: 'ignored' });
  assert.deepEqual(await picker.pick(local.port), { kind: 'selected', project: local, remote: null });
});

test('incompatible and unavailable selections only return a registered fallback', async () => {
  const picker = createProjectPicker(shell, () => [local, peer, other], async (project) => {
    if (project === other) throw new Error('offline');
    return 'incompatible';
  });
  assert.deepEqual(await picker.pick(peer.port), { kind: 'incompatible', href: 'http://localhost:4102/#board' });
  assert.deepEqual(await picker.pick(other.port), { kind: 'unavailable', href: 'http://localhost:4103/#board' });
});

test('only the active scope can send project requests and remote routing keeps guard headers', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const transport = createProjectTransport(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{}');
  });
  const old = transport.scope();
  await old.fetch('/api/state');
  const picker = createProjectPicker(shell, () => [peer], async () => 'verified');
  const result = await picker.pick(peer.port);
  assert.equal(result.kind, 'selected');
  if (result.kind !== 'selected') return;
  transport.activate(result.remote);
  await assert.rejects(old.fetch('/api/sessions/one/kill', { method: 'POST' }), { name: 'AbortError' });
  await transport.scope().fetch('/api/sessions/one/message', { method: 'POST', headers: { 'x-drawing': '1' } });
  await transport.shellFetch('/api/service-projects');
  await assert.rejects(transport.scope().fetch('/api/../api/providers/accounts'), TypeError);
  await assert.rejects(transport.scope().fetch('http://localhost:4103/api/state'), TypeError);
  assert.deepEqual(calls.map(({ url }) => url), ['/api/state', 'http://localhost:4102/api/sessions/one/message', '/api/service-projects']);
  assert.equal(calls[1].init?.credentials, 'omit');
  assert.equal(calls[1].init?.redirect, 'error');
  const headers = new Headers(calls[1].init?.headers);
  assert.equal(headers.get('x-dispatch'), '1');
  assert.equal(headers.get('x-dispatch-instance'), 'peer');
  assert.equal(headers.get('x-drawing'), '1');
});

test('the provisional handshake compares app and protocol versions, protection and instance', async (t) => {
  const hello = { protocol: 1, appVersion: '1.2.3', protected: true };
  let peerResponse = { ...hello, instanceId: peer.instanceId };
  let requestedPeer = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new Headers(init?.headers).get('x-dispatch'), '1');
    if (url === '/api/project-switch') return Response.json({ ...hello, instanceId: local.instanceId });
    assert.equal(url, 'http://localhost:4102/api/project-switch');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    requestedPeer++;
    return Response.json(peerResponse);
  });

  const picker = (project: ServiceProject = peer) => createProjectPicker(shell, () => [project], verifyProject).pick(project.port);
  assert.equal((await picker()).kind, 'selected');
  peerResponse = { ...hello, instanceId: 'reused-port' };
  assert.equal((await picker()).kind, 'unavailable');
  peerResponse = { ...hello, protected: false, instanceId: peer.instanceId };
  assert.equal((await picker()).kind, 'unavailable');
  peerResponse = { ...hello, protocol: 2, instanceId: peer.instanceId };
  assert.equal((await picker()).kind, 'incompatible');
  assert.equal((await picker({ ...peer, appVersion: '1.0.0' })).kind, 'incompatible');
  assert.equal(requestedPeer, 4, 'a registered app version mismatch needs no cross-origin request');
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
  const picker = createProjectPicker(shell, () => [peer], async () => 'verified');
  const selected = await picker.pick(peer.port);
  assert.equal(selected.kind, 'selected');
  if (selected.kind !== 'selected') return;
  projectTransport.activate(selected.remote);
  t.after(() => projectTransport.activate(null));
  await projectsApi.projects();
  await api.setPrTracking(false);
  await api.shellInfo();
  await api.setUserDefaults({ theme: 'dark' });
  await clearChats();
  assert.deepEqual(calls, [
    { url: 'http://localhost:4102/api/workspace/projects', method: 'GET', instance: 'peer' },
    { url: 'http://localhost:4102/api/workspace/pr-tracking', method: 'POST', instance: 'peer' },
    { url: '/api/info', method: 'GET', instance: null },
    { url: '/api/user-defaults', method: 'POST', instance: null },
    { url: '/api/chats', method: 'DELETE', instance: null },
  ]);
});
