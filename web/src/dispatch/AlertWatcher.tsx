// The session board can claim attention alerts even when the document is visible.
import { useEffect, useRef } from 'react';
import { watchBrowserAlerts } from '../activity/browserAlerts';

export function AlertWatcher({ onOpen }: { onOpen: (id: string) => void }) {
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => watchBrowserAlerts(
    ({ attention, question }) => attention === true && !question,
    (id) => open.current(id),
  ), []);
  return null;
}
