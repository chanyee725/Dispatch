// App and agent activity can claim browser notifications while the document is hidden.
import { useEffect, useRef } from 'react';
import { categoryOn } from './appNotify';
import { watchBrowserAlerts } from './browserAlerts';

export function ActivityAlerts({ onSession }: { onSession: (id: string) => void }) {
  const openSession = useRef(onSession);
  openSession.current = onSession;

  useEffect(() => watchBrowserAlerts(
    ({ background }) => document.visibilityState !== 'visible' &&
      (background === 'activity' || (background !== undefined && categoryOn(background))),
    (id) => openSession.current(id),
  ), []);

  return null;
}
