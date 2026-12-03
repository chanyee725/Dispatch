import { basename } from 'node:path';
import { adapt } from '../dispatch/routes.js';
import { createDelivery } from './delivery.js';
import { createNativeNotifier } from './native.js';
import { createNotificationSource } from './source.js';

export function setup(ctx, { notify = process.env.NODE_TEST_CONTEXT ? () => {} : createNativeNotifier() } = {}) {
  const dispatch = ctx.modules.dispatch;
  if (!dispatch?.hub) return {};
  const { hub, store } = dispatch;
  const delivery = createDelivery({
    hasClients: () => ctx.hub.size > 0,
    enabled: () => store.data.settings.osNotifications !== false,
    offer: (alert) => ctx.hub.broadcast('notification-offer', alert),
    notify,
  });
  const source = createNotificationSource({
    projectName: basename(dispatch.projectRoot ?? ''),
    sessions: hub.sessions.map((s) => hub.publicSession(s)),
    providers: dispatch.providers(),
    tasks: () => hub.tasks,
    taskOwner: (task) => hub.ownerSession(task)?.id,
    limits: (at) => hub.currentLimits(at),
    guard: () => store.data.settings.guard,
    preferences: () => store.data.settings,
    publish: delivery.publish,
  });
  const unsubscribe = ctx.hub.onBroadcast(source.observe);
  // A session can cross the waiting threshold without sending an event.
  const timer = setInterval(source.checkAttention, 5_000);
  timer.unref();
  return {
    routes: [
      adapt(['POST', /^\/api\/notifications\/([a-f0-9-]{36})\/claim$/, ([id]) => ({
        grant: delivery.claim(id),
      }), { maxBody: 256 }]),
      adapt(['POST', /^\/api\/notifications\/([a-f0-9-]{36})\/failed$/, ([id], body) => {
        delivery.failed(id, body.grant);
        return {};
      }, { maxBody: 256 }]),
    ],
    close() {
      unsubscribe();
      clearInterval(timer);
      delivery.close();
    },
  };
}
