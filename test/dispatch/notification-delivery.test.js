import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDelivery } from '../../server/notifications/delivery.js';

function fixture({ clients = true, enabled = true } = {}) {
  const offers = [];
  const native = [];
  const timers = new Set();
  const after = (fn) => {
    timers.add(fn);
    return () => timers.delete(fn);
  };
  const broker = createDelivery({
    hasClients: () => clients,
    enabled: () => enabled,
    offer: (data) => offers.push(data),
    notify: (...text) => native.push(text),
    after,
  });
  return {
    broker, offers, native,
    publish: () => broker.publish('app:1', { title: 'Dispatch', body: '완료' }),
    tick: () => { for (const fn of [...timers]) { timers.delete(fn); fn(); } },
    setEnabled: (value) => { enabled = value; },
  };
}

test('without a tab, the server delivers one native alert per key', () => {
  const f = fixture({ clients: false });
  f.publish();
  f.publish();
  assert.deepEqual(f.offers, []);
  assert.deepEqual(f.native, [['Dispatch', '완료']]);
});

test('two tabs and repeated claims can only obtain one browser grant', () => {
  const f = fixture();
  f.publish();
  f.publish();
  assert.equal(f.offers.length, 1);
  const [{ id }] = f.offers;
  const grant = f.broker.claim(id);
  assert.equal(typeof grant, 'string');
  assert.equal(f.broker.claim(id), null);
  f.broker.failed(id, 'other-tab');
  f.tick();
  assert.equal(f.broker.claim(id), null);
  assert.deepEqual(f.native, []);
});

test('permission or visibility preventing a claim falls back, and late tabs cannot claim', () => {
  const f = fixture();
  f.publish();
  assert.deepEqual(f.native, []);
  f.tick();
  assert.equal(f.broker.claim(f.offers[0].id), null);
  assert.deepEqual(f.native, [['Dispatch', '완료']]);
});

test('a browser execution failure from the winner falls back exactly once', () => {
  const f = fixture();
  f.publish();
  const [{ id }] = f.offers;
  const grant = f.broker.claim(id);
  f.broker.failed(id, grant);
  f.broker.failed(id, grant);
  f.tick();
  assert.deepEqual(f.native, [['Dispatch', '완료']]);
});

test('turning off native alerts before fallback leaves the browser path available', () => {
  const f = fixture();
  f.publish();
  f.setEnabled(false);
  f.tick();
  assert.deepEqual(f.native, []);
  const browser = fixture({ enabled: false });
  browser.publish();
  assert.equal(typeof browser.broker.claim(browser.offers[0].id), 'string');
  browser.tick();
  assert.deepEqual(browser.native, []);
});

test('closing the broker cancels waiting alerts without replaying them', () => {
  const f = fixture();
  f.publish();
  f.broker.close();
  f.tick();
  assert.equal(f.broker.claim(f.offers[0].id), null);
  assert.deepEqual(f.native, []);
});

test('questions stay in Dispatch when a browser cannot display the notification', () => {
  for (const clients of [true, false]) {
    const f = fixture({ clients });
    f.broker.publish('question:1', { title: 'Dispatch', body: '답을 기다려요', sessionId: 'session-1', question: true });
    if (clients) {
      const [{ id }] = f.offers;
      f.broker.failed(id, f.broker.claim(id));
    }
    f.tick();
    assert.deepEqual(f.native, []);
  }
});
