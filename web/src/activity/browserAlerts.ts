import type { NotificationOffer } from '../../../shared/dispatch/notification.ts';
import { alertsOn } from '../dispatch/lib/notify';
import { api } from '../dispatch/store';
import { events } from '../lib/events';

export function watchBrowserAlerts(
  accepts: (offer: NotificationOffer) => boolean,
  open: (id: string, offer: NotificationOffer) => void,
) {
  let watching = true;
  const eligible = (offer: NotificationOffer) => watching && alertsOn() && accepts(offer);

  async function display(offer: NotificationOffer) {
    if (!eligible(offer)) return;
    const url = `/api/notifications/${encodeURIComponent(offer.id)}`;
    const { grant } = await api<{ grant: string | null }>('POST', `${url}/claim`);
    if (!grant) return;
    const failed = () => { void api('POST', `${url}/failed`, { grant }).catch(() => {}); };
    try {
      // Visibility, permission or the mounted screen can change while waiting for the claim.
      if (!eligible(offer)) {
        failed();
        return;
      }
      const notification = new Notification(offer.title, { body: offer.body, tag: offer.id });
      notification.addEventListener('error', failed, { once: true });
      notification.addEventListener('show', () => notification.removeEventListener('error', failed), { once: true });
      notification.onclick = () => {
        window.focus();
        if (offer.sessionId) open(offer.sessionId, offer);
        notification.close();
      };
    } catch {
      failed();
    }
  }

  const unsubscribe = events.subscribeJson<NotificationOffer>('notification-offer', (offer) => {
    // Offers are live-only. Reconnecting neither fetches nor replays them.
    if (offer && typeof offer.id === 'string') void display(offer).catch(() => {});
  });
  return () => {
    watching = false;
    unsubscribe();
  };
}
