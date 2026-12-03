import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProjectPicker, createProjectTransport, serviceAddress, serviceProjects } from '../../web/src/lib/projectTransport.ts';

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
