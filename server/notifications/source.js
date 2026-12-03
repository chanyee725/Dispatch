import { createHash } from 'node:crypto';
import { alertCandidates, nextAlerts } from '../../shared/dispatch/alerts.ts';
import { attentionItems } from '../../shared/dispatch/attention.ts';
import { createDedupe, providerEvents, runEvents, sessionEvents, toastOf } from '../../shared/dispatch/app-events.ts';
import { isActivityEvent } from '../../shared/dispatch/agent-activity.ts';
import { chatRedact, MASK } from '../dispatch/chat-redact.js';
import { isQuestionTool } from '../../shared/dispatch/question-tools.ts';

// Only start alerts can add project and task metadata to the fixed copy.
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

function notificationLabel(value) {
  if (typeof value !== 'string') return '';
  const text = chatRedact(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  // Reject remaining path or markup syntax before passing plain text to either display surface.
  if (text === MASK || /[<>\\]|(?:^|[^\p{L}\p{N}])\//u.test(text)) return '';
  return [...text].slice(0, 80).join('').trimEnd();
}

// The attention strip needs the session label to match task owners. Only the question signature is kept for diffing.
function trackSession(s) {
  const { id, name, role, parent, status, state, startedAt, updatedAt, stateSince, attention, stall, stuck, interrupted } = s;
  return {
    id, name, role, parent, status, state, startedAt, updatedAt, stateSince, attention, stall, stuck, interrupted,
    turns: s.turns ?? 0,
    folder: s.folder ?? null,
    task: notificationLabel(s.task),
    pending: { length: s.pending.length },
    questions: s.pending.filter(p => isQuestionTool(p.tool)).map(p => p.requestId),
    ask: s.ask ? createHash('sha256').update(s.ask).digest('hex') : null,
    rotatedFrom: s.rotatedFrom && { name: '', mtok: s.rotatedFrom.mtok },
  };
}

export function createNotificationSource({
  sessions: initialSessions, providers: initialProviders,
  projectName, tasks, taskOwner = () => null, limits, guard, preferences = () => ({}), publish, now = Date.now,
}) {
  const project = notificationLabel(projectName) || 'Dispatch';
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
        ...(alert.reason === 'wait' && waitsForQuestion(sessions.get(alert.sessionId)) && { question: true }),
        ...(withAppError && { background: 'sessions' }),
      });
      combined ||= withAppError;
    }
    return combined;
  }

  function startCopy(body, session, eventTitle) {
    const title = session?.folder == null ? project : notificationLabel(session.folder) || 'Dispatch';
    let topic = notificationLabel(eventTitle) || session?.task;
    if (!topic && session) {
      const cards = tasks().filter((task) => task.stage !== 'done'
        && task.folder === session.folder
        && task.lead === (session.parent ?? session.id)
        && (task.owner ? taskOwner(task) === session.id : task.lead === session.id));
      if (cards.length === 1) topic = notificationLabel(cards[0].title);
    }
    return { title, body: topic ? `${body} · ${topic}` : body };
  }

  function appAlert(event) {
    if (event.type === 'session-started' && preferences().workStartNotifications !== true) return;
    if (event.type === 'session-ended' && preferences().workEndNotifications !== true) return;
    const body = event.type === 'pr' && Number.isSafeInteger(event.number) && Object.hasOwn(PR_BODY, event.state)
      ? `PR #${event.number} ${PR_BODY[event.state]}`
      : APP_BODY[event.type]?.(event);
    const toast = body && toastOf(event);
    if (!toast || !appDedupe(toast.key, now())) return;
    publish(`app:${toast.key}:${++occurrence}`, {
      ...(event.type === 'session-started' ? startCopy(body, sessions.get(event.id)) : { title: 'Dispatch', body }),
      background: toast.category,
      ...(toast.target?.session && { sessionId: toast.target.session }),
      ...(event.type === 'session-asks' && { question: true }),
    });
  }

  return {
    checkAttention,
    observe(type, data, { baseline = false, turnCompleted = false, sessionCleanup = false } = {}) {
      const at = now();
      switch (type) {
        case 'session': {
          const next = trackSession(data);
          const previous = sessions.get(next.id);
          // A provider can publish its clean result after an idle process update.
          const justCompleted = turnCompleted && previous && next.status === 'idle' &&
            next.turns > previous.turns && !next.ask && !next.pending.length;
          next.completedTurn = next.status === 'idle' && (justCompleted || previous?.completedTurn);
          sessions.set(next.id, next);
          if (baseline) break;
          const changes = sessionEvents(previous, next, at);
          const failed = changes.some((e) => e.type === 'session-error');
          const combined = checkAttention(at, failed ? next.id : undefined);
          for (const e of changes) {
            if (e.type === 'session-error' && combined) continue;
            // Stopping or removing a session can follow the same turn that already finished.
            if (e.type === 'session-ended' && (sessionCleanup || previous?.completedTurn || previous?.status === 'error')) continue;
            appAlert(e);
          }
          for (const id of next.questions) {
            if (previous?.questions.includes(id)) continue;
            publish(`question:${next.id}:${++occurrence}`, {
              title: 'Dispatch', body: APP_BODY['session-asks'](), sessionId: next.id, question: true, requestId: id,
            });
          }
          // New sessions already get a creation alert. A permission wait or automatic resume continues the same work.
          const { workStartNotifications, workEndNotifications } = preferences();
          if (workStartNotifications === true && !previous?.interrupted &&
              (previous?.status === 'idle' || previous?.status === 'error') && next.status === 'running') {
            publish(`work-start:${next.id}:${++occurrence}`, {
              ...startCopy(ACTIVITY_BODY.start, next), background: 'activity', sessionId: next.id,
            });
          }
          if (workEndNotifications === true && justCompleted) {
            publish(`work-finish:${next.id}:${++occurrence}`, {
              title: '에이전트 활동', body: ACTIVITY_BODY.finish, background: 'activity', sessionId: next.id,
            });
          }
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
          if (data.kind === 'start' && preferences().workStartNotifications !== true) break;
          if (data.kind === 'finish' && preferences().workEndNotifications !== true) break;
          const body = ACTIVITY_BODY[data.kind];
          const copy = data.kind === 'start'
            ? startCopy(body, sessions.get(data.sid), data.title)
            : { title: '에이전트 활동', body };
          publish(`activity:${data.id}`, { ...copy, background: 'activity' });
          break;
        }
      }
    },
  };
}

function waitsForQuestion(s) {
  return s?.questions.length > 0 || (s?.ask && !s.pending.length);
}
