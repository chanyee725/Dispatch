import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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

function fixture(sessions = [], clock, board = [], taskOwner, preferences = { workStartNotifications: true, workEndNotifications: true }) {
  const published = [];
  let at = now;
  const source = createNotificationSource({
    projectName: 'Example Project', sessions, providers: { openai: { connected: false } },
    tasks: () => board, taskOwner, preferences: () => preferences, limits: () => null, guard: () => undefined,
    publish: (key, event) => published.push([key, event]),
    now: clock ?? (() => at),
  });
  return { source, published, advance: (ms) => { at += ms; } };
}

for (const start of [false, true]) {
  for (const end of [false, true]) {
    test(`work start ${start}, work end ${end}: session, turn and activity events are independent`, () => {
      const { source, published } = fixture([], undefined, [], undefined, {
        workStartNotifications: start, workEndNotifications: end,
      });
      const starting = { ...session, folder: 'Workspace Project', task: '알림 설정 검증', status: 'starting' };
      const running = { ...starting, status: 'running', state: 'working' };
      const completed = { ...running, status: 'idle', state: 'resting', turns: 1 };
      source.observe('session', starting);
      source.observe('session', running);
      source.observe('session', completed, { turnCompleted: true });
      source.observe('session', completed, { turnCompleted: true });
      source.observe('session', running);
      source.observe('session', completed); // An idle transition alone is not a successful turn.
      source.observe('session', { ...completed, status: 'done', state: 'done' });
      const activity = { id: '100-1', at: now, sid: 'external', name: 'agent', file: 'fixture' };
      source.observe('activity', { ...activity, kind: 'start', title: '별도 작업' });
      source.observe('activity', { ...activity, id: '100-2', kind: 'finish' });
      source.observe('activity', { ...activity, id: '100-3', kind: 'error' });
      assert.deepEqual(published.map(([, e]) => e.body), [
        ...(start ? ['세션을 시작했어요 · 알림 설정 검증'] : []),
        ...(end ? ['에이전트가 작업을 끝냈어요'] : []),
        ...(start ? ['에이전트가 작업을 시작했어요 · 알림 설정 검증'] : []),
        ...(end ? ['세션이 끝났어요'] : []),
        ...(start ? ['에이전트가 작업을 시작했어요 · 별도 작업'] : []),
        ...(end ? ['에이전트가 작업을 끝냈어요'] : []),
        '에이전트가 작업 중에 멈췄어요',
      ]);
      if (start) assert.equal(published[0][1].title, 'Workspace Project');
    });
  }
}

test('questions and approvals keep their alerts with work notifications off', () => {
  const running = { ...session, status: 'running', state: 'working' };
  const { source, published, advance } = fixture([running], undefined, [], undefined, {});
  const approval = { ...running, status: 'waiting', state: 'waiting', pending: [{ requestId: 'approval-fixture' }] };
  source.observe('session', approval);
  advance(3 * 60_000);
  source.checkAttention();
  source.checkAttention();
  source.observe('session', running);
  source.observe('session', {
    ...session, state: 'waiting', stateSince: now + 3 * 60_000, ask: 'private question fixture',
  }, { turnCompleted: true });
  assert.deepEqual(published.map(([, e]) => e.body), [
    '3분 넘게 사람을 기다려요', '세션이 답을 기다려요',
  ]);
});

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

test('creation uses board metadata and a later turn uses the registered session task', () => {
  const lead = { ...session, role: 'lead', status: 'starting', folder: null };
  const board = [
    { id: 'board-1', lead: lead.id, folder: null, title: '알림 제목 정리', stage: 'impl' },
    { id: 'board-2', lead: lead.id, folder: null, title: '지난 작업', stage: 'done' },
    { id: 'board-3', lead: 'other-lead', folder: null, title: '다른 팀 작업', stage: 'impl' },
  ];
  const { source, published } = fixture([], undefined, board);
  source.observe('session', lead);
  source.observe('session', { ...lead, status: 'running' });
  const idle = { ...lead, status: 'idle', task: '브라우저/OS\n알림 확인' };
  source.observe('session', idle);
  source.observe('session', { ...idle, status: 'running' });
  source.observe('session', { ...idle, status: 'waiting' });
  source.observe('session', { ...idle, status: 'running' });
  assert.deepEqual(published.map(([, e]) => [e.title, e.body, e.background]), [
    ['Example Project', '팀을 만들었어요 · 알림 제목 정리', 'sessions'],
    ['Example Project', '에이전트가 작업을 시작했어요 · 브라우저/OS 알림 확인', 'activity'],
  ]);
});

for (const [scenario, folder, ownerId, expectedBody] of [
  ['another assignee', 'Widget', 'other-session', '에이전트가 작업을 시작했어요'],
  ['another project', 'Other', session.id, '에이전트가 작업을 시작했어요'],
  ['unknown project', undefined, session.id, '에이전트가 작업을 시작했어요'],
  ['matching assignee and project', 'Widget', session.id, '에이전트가 작업을 시작했어요 · 카드 제목'],
]) {
  test(`an open team card with ${scenario} supplies only directly attributed copy`, () => {
    const member = { ...session, parent: 'lead', folder: 'Widget' };
    const board = [{ id: 'board-1', lead: member.parent, folder, owner: 'fixture-owner', title: '카드 제목', stage: 'impl' }];
    const { source, published } = fixture([member], undefined, board, () => ownerId);
    source.observe('session', { ...member, status: 'running' });
    assert.deepEqual(published.map(([, e]) => e.body), [expectedBody]);
  });
}

test('a task with a space at the start of a POSIX path component uses fixed start copy', () => {
  const { source, published } = fixture([session]);
  source.observe('session', { ...session, status: 'running', task: '파일 확인 (/ Example/Report)' });
  assert.deepEqual(published.map(([, e]) => e.body), ['에이전트가 작업을 시작했어요']);
});

test('explicit activity titles are bounded and sensitive or unrelated fields stay out of start alerts', () => {
  const { source, published } = fixture();
  const activity = { id: '100-1', at: now, kind: 'start', sid: session.id, name: session.name, file: '/private/document', section: 'private section fixture' };
  source.observe('activity', { ...activity, title: '작업 '.repeat(30) });
  source.observe('activity', { ...activity, id: '100-2', title: '/example/private' });
  source.observe('session', {
    ...session, prompt: 'private prompt fixture', commonPrompt: 'private brief fixture',
    cwd: '/private/worktree', last: 'private reply fixture', ask: 'private question fixture',
    task: 'password=fixture-only',
  });
  assert.deepEqual(published.map(([, e]) => [e.title, e.body]), [
    ['Example Project', `에이전트가 작업을 시작했어요 · ${'작업 '.repeat(27).slice(0, 80)}`],
    ['Example Project', '에이전트가 작업을 시작했어요'],
    ['Example Project', '세션을 시작했어요 · password=[가림]'],
  ]);
});

test('the live session path shares its workspace project across browser offers and native delivery', async (t) => {
  const hub = createHub();
  const sent = [];
  const existing = { ...session, interrupted: true, turns: 0 };
  const dispatchHub = Object.assign(Object.create(Hub.prototype), {
    live: new Map(), store: { data: { sessions: { [existing.id]: existing }, settings: { workStartNotifications: true } }, save() {} },
    currentLimits: () => null, topFolders: async () => ['Workspace Project'], endTurn() {},
  });
  existing.folder = await dispatchHub.resolveFolder('Workspace Project', null);
  existing.cwd = '/example/Widget/.dispatch/wt/member-1';
  const notifications = setup({ hub, modules: { dispatch: {
    projectRoot: '/example/Widget', store: dispatchHub.store, hub: dispatchHub, providers: () => ({}),
  } } }, { notify: (...text) => sent.push(text) });
  t.after(notifications.close);
  dispatchHub.on('session', (data, options) => hub.broadcast('session', data, options));

  dispatchHub.touch(existing, { status: 'running', interrupted: false });
  assert.deepEqual(sent, []);
  dispatchHub.touch(existing, { status: 'idle' });
  dispatchHub.setSessionTask(existing.id, '--작업 제목');
  dispatchHub.touch(existing, { status: 'running' });
  dispatchHub.touch(existing, { status: 'running' });
  assert.deepEqual(sent, [['Workspace Project', '에이전트가 작업을 시작했어요 · --작업 제목']]);

  dispatchHub.onClaude(existing, { type: 'result', subtype: 'success' });
  assert.equal(sent.length, 1, 'end is still disabled while start is enabled');

  dispatchHub.store.data.settings.workEndNotifications = true;
  dispatchHub.touch(existing, { status: 'running' });
  dispatchHub.onClaude(existing, { type: 'result', subtype: 'success' });
  assert.deepEqual(sent.slice(1), [
    sent[0],
    ['에이전트 활동', '에이전트가 작업을 끝냈어요'],
  ]);

  const offers = [];
  const req = new EventEmitter();
  hub.attach(req, {
    writeHead() {},
    write(chunk) {
      if (chunk.startsWith('event: notification-offer\n')) offers.push(JSON.parse(chunk.split('\n')[1].slice(6)));
    },
  });
  t.after(() => req.emit('close'));
  dispatchHub.touch(existing, { status: 'running' });
  dispatchHub.touch(existing, { status: 'running' });
  assert.equal(offers.length, 1);
  assert.deepEqual([offers[0].title, offers[0].body], sent[0]);

  const fresh = { ...session, id: 'fresh-session', status: 'starting', startedAt: Date.now() };
  dispatchHub.store.data.sessions[fresh.id] = fresh;
  dispatchHub.touch(fresh);
  dispatchHub.touch(fresh, { status: 'running' });
  assert.equal(offers.length, 2);
  assert.deepEqual([offers[1].title, offers[1].body], ['Widget', '세션을 시작했어요']);
  dispatchHub.onClaude(existing, { type: 'result', subtype: 'success' });
  dispatchHub.touch(existing, { status: 'idle' });
  dispatchHub.kill(existing.id);
  dispatchHub.kill(fresh.id, { sessionCleanup: true });
  assert.equal(offers.length, 3, 'duplicate idle and cleanup do not add a finish');
  assert.deepEqual([offers[2].title, offers[2].body], sent[2]);
  assert.equal(sent.length, 3);
});

test('a provider result after an idle process update still completes the work once', () => {
  const running = { ...session, status: 'running', turns: 0 };
  const { source, published } = fixture([running], undefined, [], undefined, { workEndNotifications: true });
  source.observe('session', { ...session, turns: 0 });
  source.observe('session', { ...session, turns: 1 }, { turnCompleted: true });
  source.observe('session', { ...session, turns: 1 }, { turnCompleted: true });
  assert.deepEqual(published.map(([, e]) => e.body), ['에이전트가 작업을 끝냈어요']);
});

test('Claude errors and interrupted turns do not count as normal completions', () => {
  const working = { ...session, provider: 'claude', status: 'running', turns: 0 };
  const hub = Object.assign(Object.create(Hub.prototype), {
    live: new Map(), store: { data: { sessions: { [working.id]: working }, settings: {} }, save() {} },
    endTurn() {},
  });
  const { source, published } = fixture([hub.publicSession(working)], undefined, [], undefined, { workEndNotifications: true });
  hub.on('session', (data, options) => source.observe('session', data, options));
  hub.onClaude(working, { type: 'result', subtype: 'error', is_error: true });
  hub.touch(working, { status: 'running' });
  const runtime = hub.rt(working.id);
  runtime.proc = { stdin: { write() {} } };
  hub.interrupt(working.id);
  hub.onClaude(working, { type: 'result', subtype: 'success' });
  assert.deepEqual(published, []);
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
  const bodies = () => published.filter(([, e]) => e.background !== 'activity').map(([, e]) => e.body);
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
