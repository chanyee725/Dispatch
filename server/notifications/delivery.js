import { randomUUID } from 'node:crypto';

const OFFER_MS = 1_500;
const ERROR_REPORT_MS = 30_000;

function schedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/** The server owns each live offer. Only the winning browser may report that its display failed. */
export function createDelivery({ hasClients, enabled, offer, notify, after = schedule }) {
  const pending = new Map();
  const seen = new Set();
  const native = ({ title, body, question }) => {
    if (!question && enabled()) void notify(title, body);
  };
  const retire = (id, entry) => {
    entry.cancel();
    pending.delete(id);
  };
  let closed = false;
  return {
    publish(key, alert) {
      if (closed || seen.has(key)) return;
      seen.add(key);
      if (!hasClients()) {
        native(alert);
        return;
      }
      const id = randomUUID();
      const entry = {
        alert, grant: null,
        cancel: after(() => {
          retire(id, entry);
          native(alert);
        }, OFFER_MS),
      };
      pending.set(id, entry);
      offer({ id, ...alert });
    },
    claim(id) {
      const entry = pending.get(id);
      if (!entry || entry.grant) return null;
      entry.grant = randomUUID();
      entry.cancel();
      // An unacknowledged grant may already have displayed. Only explicit failure can trigger a fallback.
      entry.cancel = after(() => retire(id, entry), ERROR_REPORT_MS);
      return entry.grant;
    },
    failed(id, grant) {
      const entry = pending.get(id);
      if (!entry?.grant || entry.grant !== grant) return;
      retire(id, entry);
      native(entry.alert);
    },
    close() {
      closed = true;
      seen.clear();
      for (const [id, entry] of pending) retire(id, entry);
    },
  };
}
