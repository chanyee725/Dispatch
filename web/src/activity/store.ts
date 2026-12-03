// Read the current project's activity history, then offer only the live events after that first read.
import { parseActivityLog } from '../../../shared/dispatch/agent-activity.ts';
import { events } from '../lib/events';
import { projectTransport, type ProjectScope } from '../lib/projectTransport.ts';
import { addEvent, type ActivityEvent, type ActivityLog } from './activity';

type Listener = (event: ActivityEvent) => void;

function watchActivity(scope: ProjectScope) {
  let log: ActivityLog = { events: [] };
  let loaded = false;
  let first = true;
  const listeners = new Set<Listener>();

  function load() {
    void scope.fetch('/api/activity')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || scope.signal.aborted) return;
        let next = parseActivityLog(d);
        for (const event of log.events) next = addEvent(next, event);
        log = next;
        loaded = true;
      })
      .catch(() => {});
  }

  const offActivity = events.subscribeJson<unknown>('activity', (event) => {
    const next = addEvent(log, event);
    if (next === log) return;
    log = next;
    if (loaded) for (const listener of listeners) listener(event as ActivityEvent);
  });
  const offConnection = events.onConnection((online) => {
    if (!online) return;
    if (!first) load();
    first = false;
  });
  load();

  return {
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        offActivity();
        offConnection();
        stores.delete(scope);
      };
    },
  };
}

const stores = new WeakMap<ProjectScope, ReturnType<typeof watchActivity>>();

export function onNewActivity(fn: Listener) {
  const scope = projectTransport.scope();
  if (scope.remote) return () => {};
  let store = stores.get(scope);
  if (!store) stores.set(scope, store = watchActivity(scope));
  return store.subscribe(fn);
}
