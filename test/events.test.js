import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHub } from '../server/events.js';

const fakeClient = () => {
  const req = new EventEmitter();
  const res = {
    out: '', writableLength: 0, ended: false,
    writeHead() {},
    write(s) { this.out += s; },
    end() { this.ended = true; },
  };
  return { req, res };
};

test('hub: broadcast reaches every attached client until it closes', () => {
  const hub = createHub();
  const a = fakeClient();
  const b = fakeClient();
  hub.attach(a.req, a.res);
  hub.attach(b.req, b.res);
  hub.broadcast('file', { id: 1 });
  assert.match(a.res.out, /event: file\ndata: \{"id":1\}/);
  assert.match(b.res.out, /event: file\ndata: \{"id":1\}/);
  a.req.emit('close');
  hub.broadcast('file', { id: 2 });
  assert.doesNotMatch(a.res.out, /"id":2/);
  assert.match(b.res.out, /"id":2/);
  b.req.emit('close');
  assert.equal(hub.size, 0);
});

test('hub: frames queued during a remote check wait for the next check', async t => {
  const hub = createHub();
  t.after(() => hub.closeAll());
  const { req, res } = fakeClient();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const validate = t.mock.fn(() => second.promise);
  validate.mock.mockImplementationOnce(() => first.promise);
  hub.attach(req, res, (_event, data) => data, validate);

  hub.broadcast('tasks', ['first']);
  hub.broadcast('tasks', ['second']);
  await Promise.resolve();
  assert.equal(validate.mock.callCount(), 1);
  assert.equal(res.out, ': connected\n\n');

  hub.broadcast('tasks', ['late']);
  first.resolve(true);
  await Promise.resolve();
  assert.equal(validate.mock.callCount(), 2);
  assert.match(res.out, /"first".*"second"/s);
  assert.doesNotMatch(res.out, /"late"/);

  second.resolve(false);
  await Promise.resolve();
  assert.doesNotMatch(res.out, /"late"/);
  assert.equal(res.ended, true);
  assert.equal(hub.size, 0);
  assert.equal(req.listenerCount('close'), 0);
});
