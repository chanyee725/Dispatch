import { createHash } from 'node:crypto';
import { alertCandidates, nextAlerts } from '../../shared/dispatch/alerts.ts';
import { attentionItems } from '../../shared/dispatch/attention.ts';
import { createDedupe, providerEvents, runEvents, sessionEvents, toastOf } from '../../shared/dispatch/app-events.ts';
import { isActivityEvent } from '../../shared/dispatch/agent-activity.ts';

// Use fixed copy on both display surfaces. Session names, paths, provider error text and questions can contain free text.
const APP_BODY = {
  'session-started': (e) => e.team ? '팀을 만들었어요' : '세션을 시작했어요',
  'session-ended': () => '세션이 끝났어요',
  'session-error': () => '세션에 오류가 났어요',
  'session-asks': () => '세션이 답을 기다려요',
  'session-rotated': () => '새 세션으로 바꿨어요',
  'model-connected': () => '모델을 연결했어요',
  'model-disconnected': () => '모델 연결을 끊었어요',
  'model-error': () => '모델 연결에 문제가 있어요',
  'settings-saved': () => '설정을 저장했어요',
  'run-started': () => '파이프라인 실행을 시작했어요',
  'run-ended': (e) => e.failed ? '파이프라인 실행이 실패했어요' : '파이프라인 실행이 끝났어요',
};
const PR_BODY = { open: '열렸어요', merged: '병합됐어요', closed: '닫혔어요' };
const ACTIVITY_BODY = { start: '에이전트가 작업을 시작했어요', finish: '에이전트가 작업을 끝냈어요', error: '에이전트가 작업 중에 멈췄어요' };

// The attention strip needs the session label to match task owners. Only the question signature is kept for diffing.
function trackSession(s) {
  const { id, name, role, parent, status, state, startedAt, updatedAt, stateSince, attention, stall, stuck } = s;
  return {
    id, name, role, parent, status, state, startedAt, updatedAt, stateSince, attention, stall, stuck,
    pending: { length: s.pending.length },
    ask: s.ask ? createHash('sha256').update(s.ask).digest('hex') : null,
    rotatedFrom: s.rotatedFrom && { name: '', mtok: s.rotatedFrom.mtok },
  };
}

export function createNotificationSource({
  sessions: initialSessions, providers: initialProviders,
  tasks, limits, guard, publish, now = Date.now,
}) {
  const sessions = new Map(initialSessions.map((s) => [s.id, trackSession(s)]));
  let providers = initialProviders;
  const openedAt = now();
  const runs = new Map();
  const prs = new Map();
  const appDedupe = createDedupe();
  let occurrence = 0;

  function candidates(at) {
    const items = attentionItems({
      sessions: [...sessions.values()], tasks: tasks(), limits: limits(at), guard: guard(), now: at,
      stateOf: (s) => s.state,
    });
    return alertCandidates(items, at, (id) => sessions.get(id)?.name);
  }

  // Seed from persisted state. Snapshot sends on initial connect or reconnect never enter the notification pipeline.
  let active = new Set(candidates(openedAt).map((alert) => alert.key));
  function checkAttention(at = now(), errorSession) {
    const next = nextAlerts(active, candidates(at));
    active = next.active;
    let combined = false;
    for (const alert of next.fire) {
      const withAppError = alert.reason === 'failed' && alert.sessionId === errorSession;
      const title = alert.reason === 'limit' ? alert.title : 'Dispatch';
      publish(`attention:${alert.key}:${++occurrence}`, {
        title, body: alert.body, attention: true,
        ...(alert.sessionId && { sessionId: alert.sessionId }),
        ...(withAppError && { background: 'sessions' }),
      });
      combined ||= withAppError;
    }
    return combined;
  }

  function appAlert(event) {
    const body = event.type === 'pr' && Number.isSafeInteger(event.number) && Object.hasOwn(PR_BODY, event.state)
      ? `PR #${event.number} ${PR_BODY[event.state]}`
      : APP_BODY[event.type]?.(event);
    const toast = body && toastOf(event);
    if (!toast || !appDedupe(toast.key, now())) return;
    publish(`app:${toast.key}:${++occurrence}`, {
      title: 'Dispatch', body, background: toast.category,
      ...(toast.target?.session && { sessionId: toast.target.session }),
    });
  }

  return {
    checkAttention,
    observe(type, data, { baseline = false } = {}) {
      const at = now();
      switch (type) {
        case 'session': {
          const next = trackSession(data);
          const changes = sessionEvents(sessions.get(next.id), next, at);
          sessions.set(next.id, next);
          const failed = changes.some((e) => e.type === 'session-error');
          const combined = checkAttention(at, failed ? next.id : undefined);
          for (const e of changes) if (!combined || e.type !== 'session-error') appAlert(e);
          break;
        }
        case 'removed':
          sessions.delete(data.id);
          checkAttention(at);
          break;
        case 'tasks':
        case 'limits':
          checkAttention(at);
          break;
        case 'providers':
          if (!baseline) providerEvents(providers, data).forEach(appAlert);
          providers = data;
          break;
        case 'settings':
          checkAttention(at);
          if (!baseline) appAlert({ type: 'settings-saved' });
          break;
        case 'run':
          runEvents(runs, prs, data, openedAt).forEach(appAlert);
          break;
        case 'activity': {
          if (!isActivityEvent(data) || !Object.hasOwn(ACTIVITY_BODY, data.kind)) break;
          publish(`activity:${data.id}`, { title: '에이전트 활동', body: ACTIVITY_BODY[data.kind], background: 'activity' });
          break;
        }
      }
    },
  };
}
