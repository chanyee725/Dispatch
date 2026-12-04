import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DONE_LIMIT, attentionTaskIds, chatTarget, etaLine, groupByStage, span, stageSpans, taskAssignees, taskWarn, visibleTasks } from '../../web/src/dispatch/lib/board.ts';
import type { BoardTask, Session } from '../../web/src/dispatch/types.ts';

const MIN = 60_000;
const mk = (id: string, stage: BoardTask['stage'], stageAt: number, extra: Partial<BoardTask> = {}): BoardTask =>
  ({ id, lead: 'l', title: id, stage, owner: null, createdAt: 0, stageAt, updatedAt: 0, etaAt: null, note: '', ...extra });

test('groupByStage fills every column and puts the longest-standing first', () => {
  const g = groupByStage([mk('b', 'impl', 20), mk('a', 'impl', 10), mk('c', 'blocked', 5)]);
  assert.deepEqual(g.impl.map(t => t.id), ['a', 'b']);
  assert.deepEqual(g.blocked.map(t => t.id), ['c']);
  assert.deepEqual(g.done, []);
  assert.deepEqual(Object.keys(g), ['plan', 'impl', 'review', 'test', 'merge', 'done', 'blocked']);
});

test('stageSpans sums revisited stages and runs the current one to now', () => {
  const t = mk('x', 'test', 30 * MIN, { stages: [{ stage: 'plan', at: 0 }, { stage: 'impl', at: 10 * MIN }, { stage: 'review', at: 20 * MIN }, { stage: 'impl', at: 25 * MIN }, { stage: 'test', at: 30 * MIN }] });
  assert.deepEqual(stageSpans(t, 42 * MIN), [
    { stage: 'plan', ms: 10 * MIN }, { stage: 'impl', ms: 15 * MIN }, { stage: 'review', ms: 5 * MIN }, { stage: 'test', ms: 12 * MIN },
  ]);
});

test('stageSpans seeds a task without history from its stage time', () => {
  assert.deepEqual(stageSpans(mk('x', 'review', 5 * MIN), 8 * MIN), [{ stage: 'review', ms: 3 * MIN }]);
});

test('span formats minutes, hours and days', () => {
  assert.equal(span(30_000), '방금');
  assert.equal(span(12 * MIN), '12분');
  assert.equal(span(72 * MIN), '1시간 12분');
  assert.equal(span(49 * 60 * MIN), '2일');
});

test('etaLine: minutes left, almost, late, none, done', () => {
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: 100 * MIN }, 90 * MIN), { text: '10분 남음', late: false, estimated: false });
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: 100 * MIN + 20_000 }, 100 * MIN), { text: '곧 끝나요', late: false, estimated: false });
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: 100 * MIN }, 100 * MIN), { text: '기한 초과', late: true, estimated: false });
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: 100 * MIN }, 115 * MIN), { text: '15분 지남', late: true, estimated: false });
  assert.equal(etaLine({ stage: 'impl', etaAt: null }, 0), null);
  assert.equal(etaLine({ stage: 'done', etaAt: 5 }, 0), null);
});

test('board ETA hides old terminal countdowns and shows a new ETA after refresh', () => {
  const now = 4320 * MIN;
  assert.equal(etaLine({ stage: 'blocked', etaAt: MIN }, now), null);
  assert.equal(etaLine({ stage: 'done', etaAt: MIN }, now), null);
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: null, etaRefreshNeeded: true }, now),
    { text: 'ETA 갱신이 필요해요', late: false, estimated: false });
  assert.deepEqual(etaLine({ stage: 'impl', etaAt: now + 12 * MIN }, now),
    { text: '12분 남음', late: false, estimated: false });
});

test('etaLine keeps the automatic marker as a fixed deadline approaches and passes', () => {
  const task = mk('review', 'review', 75 * MIN, { etaAt: 100 * MIN, etaEstimated: true });
  assert.deepEqual(etaLine(task, 88 * MIN), { text: '약 12분 남음(예상)', late: false, estimated: true });
  assert.deepEqual(etaLine(task, 99.5 * MIN), { text: '곧 끝나요(예상)', late: false, estimated: true });
  assert.deepEqual(etaLine(task, 100.5 * MIN), { text: '기한 초과(예상)', late: true, estimated: true });
  assert.deepEqual(etaLine(task, 114 * MIN), { text: '14분 지남(예상)', late: true, estimated: true });
  assert.equal(task.etaAt, 100 * MIN);
});

test('stageProgress: step on 계획 → 구현 → 리뷰 → 테스트 → 머지 (#1028)', async () => {
  const { stageProgress } = await import('../../web/src/dispatch/lib/board.ts');
  assert.equal(stageProgress('review')?.text, '리뷰 · 3/5');
  assert.equal(stageProgress('plan')?.text, '계획 · 1/5');
  assert.equal(stageProgress('merge')?.text, '머지 · 5/5');
  assert.deepEqual([stageProgress('test')?.step, stageProgress('test')?.total], [4, 5]);
  assert.equal(stageProgress('done'), null);
  assert.equal(stageProgress('blocked'), null);
});

test('완료 column lists the newest first and caps at DONE_LIMIT with a hidden count', () => {
  const done = Array.from({ length: DONE_LIMIT + 3 }, (_, i) => mk(`d${i}`, 'done', i));
  const g = groupByStage(done);
  assert.equal(g.done[0]!.id, `d${DONE_LIMIT + 2}`);
  const v = visibleTasks('done', g.done, false);
  assert.equal(v.shown.length, DONE_LIMIT);
  assert.equal(v.more, 3);
  assert.equal(visibleTasks('done', g.done, true).more, 0);
  assert.equal(visibleTasks('done', g.done, true).shown.length, DONE_LIMIT + 3);
  const impl = groupByStage(Array.from({ length: 15 }, (_, i) => mk(`i${i}`, 'impl', i))).impl;
  assert.equal(visibleTasks('impl', impl, false).shown.length, 15);
});

test('taskWarn keeps blocked and stuck reasons separate from ETA', () => {
  assert.equal(taskWarn(mk('a', 'impl', 0, { etaAt: 100 * MIN })), null);
  assert.deepEqual(taskWarn({ stage: 'blocked', note: '리뷰 대기' }), { text: '리뷰 대기', tone: 'bad' });
  assert.equal(taskWarn({ stage: 'blocked', note: '' })?.text, '막혔어요');
  assert.equal(taskWarn({ stage: 'blocked', note: '마지막 작업', blockedReason: '승인 대기' })?.text, '승인 대기');
  assert.deepEqual(taskWarn({ stage: 'impl', note: '', stuck: { reason: 'over-eta', label: '예상 20분의 1.5배', stage: 'impl', etaMinutes: 20, sinceMs: 0 } }), { text: '예상 20분의 1.5배', tone: 'warn' });
});

test('attentionTaskIds finds task and merge alerts without including session and limit alerts', () => {
  const ids = attentionTaskIds([{ key: 't:a' }, { key: 'm:b' }, { key: 's:c' }, { key: 'l:five' }]);
  assert.deepEqual([...ids].sort(), ['a', 'b']);
});

test('taskAssignees resolves names and IDs without reusing a removed owner ID', () => {
  const lead = { id: 'lead', name: 'Lead Fixture', role: 'lead', roleName: '관리자', folder: 'alpha' };
  const owner = { id: 'impl', name: 'Owner Fixture', role: 'impl', roleName: '구현자', folder: 'alpha', parent: lead.id };
  const sessions = [lead, owner] as Session[];
  const task = mk('x', 'impl', 0, { folder: 'alpha', lead: lead.name, owner: owner.name });
  assert.equal(taskAssignees(task, sessions).leadLabel, 'Lead Fixture · 관리자');
  assert.equal(taskAssignees(task, sessions).ownerLabel, 'Owner Fixture · 구현자');
  assert.equal(taskAssignees({ ...task, owner: owner.id }, sessions).owner?.id, owner.id);
  assert.equal(taskAssignees({ ...task, ownerId: 'removed' }, sessions).ownerLabel, '종료된 세션');
  assert.equal(taskAssignees({ ...task, lead: 'removed' }, sessions).leadLabel, '종료된 세션');
  assert.equal(taskAssignees({ ...task, lead: null, owner: null }, sessions).leadLabel, '관리자 미배정');
});

const chatOwner = { id: 'owner', status: 'running' } as Session;
const chatLead = { id: 'lead', status: 'idle' } as Session;

test('chatTarget prefers the live owner over the live lead', () => {
  assert.equal(chatTarget({ owner: chatOwner, lead: chatLead })?.id, 'owner');
});

test('chatTarget falls back to the live lead when the owner ended', () => {
  assert.equal(chatTarget({ owner: { ...chatOwner, status: 'done' }, lead: chatLead })?.id, 'lead');
});

test('chatTarget returns no session when both owner and lead ended', () => {
  assert.equal(chatTarget({ owner: { ...chatOwner, status: 'done' }, lead: { ...chatLead, status: 'error' } }), undefined);
});

test('chatTarget returns no session for an unassigned task', () => {
  assert.equal(chatTarget({ owner: undefined, lead: undefined }), undefined);
});
