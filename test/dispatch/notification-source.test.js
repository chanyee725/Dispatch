import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHub } from '../../server/events.js';
import { Hub } from '../../server/dispatch/hub.js';
import { setup } from '../../server/notifications/index.js';
import { createNotificationSource } from '../../server/notifications/source.js';

const now = 1_000_000;
const session = {
  id: 'session-1', name: 'private label fixture', pending: [],
  status: 'idle', state: 'resting', startedAt: now, stateSince: now,
};

function fixture(sessions = [], clock) {
  const published = [];
  let at = now;
  const source = createNotificationSource({
    sessions, providers: { openai: { connected: false } },
    tasks: () => [], limits: () => null, guard: () => undefined,
    publish: (key, event) => published.push([key, event]),
    now: clock ?? (() => at),
  });
  return { source, published, advance: (ms) => { at += ms; } };
}

test('saved failures and reconnect snapshots do not enqueue alerts', () => {
  const failed = { ...session, status: 'error', state: 'failed' };
  const { source, published } = fixture([failed]);
  source.observe('snapshot', { sessions: [failed] });
  source.observe('session', failed);
  source.observe('providers', { openai: { connected: true } }, { baseline: true });
  source.checkAttention();
  assert.deepEqual(published, []);
});

test('session failure produces one offer eligible for the board and a hidden browser', () => {
  const { source, published } = fixture([session]);
  const failed = { ...session, status: 'error', state: 'failed' };
  source.observe('session', failed);
  source.observe('session', failed);
  assert.deepEqual(published, [['attention:s:session-1|failed:1', {
    title: 'Dispatch', body: '오류로 끝났어요', sessionId: session.id,
    attention: true, background: 'sessions',
  }]]);
});

test('a waiting session generates both its new question and its three-minute threshold without free text', () => {
  const { source, published, advance } = fixture([session]);
  source.observe('session', { ...session, status: 'waiting', state: 'waiting', ask: 'private question fixture' });
  advance(3 * 60_000);
  source.checkAttention();
  source.checkAttention();
  assert.deepEqual(published.map(([, e]) => e.body), ['세션이 답을 기다려요', '3분 넘게 사람을 기다려요']);
  for (const fragment of [session.name, 'private question fixture']) assert.ok(!JSON.stringify(published).includes(fragment));
});

test('the remaining app and activity events only deliver notification-safe metadata', () => {
  const { source, published } = fixture();
  source.observe('providers', { openai: { connected: true, name: 'private label fixture' } });
  source.observe('settings', {}, { baseline: true });
  source.observe('settings', {});
  const run = { file: 'private/path', runId: 'run-1', run: { startedAt: now, state: 'running' } };
  source.observe('run', { ...run, session: { pr: { number: 100, state: 'open' } } });
  source.observe('run', {
    ...run, run: { ...run.run, state: 'failed', endedAt: now + 100 },
    session: { pr: { number: 100, state: 'closed' } },
  });
  const activity = { id: '100-1', at: now, kind: 'progress', sid: session.id, name: session.name, file: run.file };
  source.observe('activity', activity);
  source.observe('activity', { ...activity, kind: 'finish' });
  assert.deepEqual(published.map(([, e]) => e.body), [
    '모델을 연결했어요', '설정을 저장했어요', '파이프라인 실행을 시작했어요',
    '파이프라인 실행이 실패했어요', 'PR #100 닫혔어요', '에이전트가 작업을 끝냈어요',
  ]);
  for (const fragment of [session.name, run.file]) assert.ok(!JSON.stringify(published).includes(fragment));
});


test('the live server event path reaches the native notifier with no SSE clients', (t) => {
  const hub = createHub();
  const sent = [];
  const store = { data: { settings: {} } };
  const notifications = setup({
    hub,
    modules: {
      dispatch: {
        store,
        hub: { sessions: [session], tasks: [], publicSession: (s) => s, currentLimits: () => null },
        providers: () => ({}),
      },
    },
  }, { notify: (...text) => sent.push(text) });
  t.after(notifications.close);

  const failed = { ...session, status: 'error', state: 'failed' };
  hub.broadcast('session', failed);
  hub.broadcast('session', failed);
  assert.deepEqual(sent, [['Dispatch', '오류로 끝났어요']]);

  store.data.settings.osNotifications = false;
  hub.broadcast('settings', store.data.settings, { baseline: true });
  hub.broadcast('session', { ...session, status: 'done', state: 'done' });
  assert.equal(sent.length, 1);
});

test('only the unresolved final question produces new-question and delayed OS offers', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const sender = { ...session, status: 'running', state: 'working', canSpawn: true };
  const recipient = { ...session, id: 'peer', name: 'Bo', parent: sender.id, status: 'running' };
  const another = { ...recipient, id: 'another-peer', name: 'Jae' };
  const sessions = { [sender.id]: sender, [recipient.id]: recipient, [another.id]: another };
  const hub = Object.assign(Object.create(Hub.prototype), {
    live: new Map(), store: { data: { sessions, settings: {} }, save() {} },
  });
  const { source, published } = fixture([hub.publicSession(sender)], Date.now);
  const bodies = () => published.map(([, e]) => e.body);
  hub.on('session', (s) => source.observe('session', s));
  hub.rt(sender.id).lastText = '@Bo, 확인할까요?';
  hub.touch(sender, { status: 'idle' });
  t.mock.timers.tick(3 * 60_000);
  source.checkAttention();
  assert.deepEqual(published, []);

  hub.touch(sender, { status: 'running' });
  hub.rt(sender.id).lastText = '@Bo, Jae님: 확인할까요?';
  hub.touch(sender, { status: 'idle' });
  assert.deepEqual(bodies(), ['세션이 답을 기다려요']);
  t.mock.timers.tick(3 * 60_000);
  source.checkAttention();
  assert.deepEqual(bodies(), ['세션이 답을 기다려요', '3분 넘게 사람을 기다려요']);
});
