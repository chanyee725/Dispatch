// App and agent activity can claim browser notifications while the document is hidden.
import { useEffect, useRef } from 'react';
import { categoryOn } from './appNotify';
import { watchBrowserAlerts } from './browserAlerts';
import type { NotificationOffer } from '../../../shared/dispatch/notification.ts';

export function ActivityAlerts({ onSession }: { onSession: (id: string, offer: NotificationOffer) => void }) {
  const openSession = useRef(onSession);
  openSession.current = onSession;

  useEffect(() => watchBrowserAlerts(
    ({ background, question }) => question === true || (document.visibilityState !== 'visible' &&
      (background === 'activity' || (background !== undefined && categoryOn(background)))),
    (id, offer) => openSession.current(id, offer),
  ), []);

  return null;
}
