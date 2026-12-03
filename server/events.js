// Server-Sent Events hub shared by all modules: hub.broadcast(event, data).
// hub.onAttach(fn) runs fn(sendTo, filtered) for each new client, so a module can send it a first snapshot.

const HEARTBEAT_MS = 25_000;
const MAX_REMOTE_BUFFER_BYTES = 4 * 1024 * 1024;

function eventFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function createHub() {
  const clients = new Map();
  const attachers = [];
  const observers = new Set();

  function attach(req, res, projectEvent = null, validateRemote = null) {
    let pending = [];
    let pendingBytes = 0;
    let flushing = false;

    const cleanup = () => {
      clients.delete(res);
      clearInterval(ping);
      req.off('close', cleanup);
      pending = [];
    };
    const close = () => {
      cleanup();
      res.end();
    };

    async function flush() {
      try {
        while (clients.has(res) && pending.length) {
          // Check each batch after it is queued. Frames arriving during a lookup need a fresh check.
          const batch = pending;
          const batchBytes = pendingBytes;
          pending = [];
          const valid = await validateRemote();
          if (!clients.has(res)) return;
          if (!valid) return close();
          pendingBytes -= batchBytes;
          res.write(batch.join(''));
        }
      } catch {
        if (clients.has(res)) close();
      } finally {
        flushing = false;
      }
    }

    function send(frame) {
      if (!validateRemote) return res.write(frame);
      pendingBytes += Buffer.byteLength(frame);
      if (pendingBytes + res.writableLength > MAX_REMOTE_BUFFER_BYTES) return close();
      pending.push(frame);
      if (flushing) return;
      flushing = true;
      queueMicrotask(flush);
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    clients.set(res, { projectEvent, send, close });
    const ping = setInterval(() => send(': ping\n\n'), HEARTBEAT_MS);
    req.on('close', cleanup);

    const sendTo = (event, data) => {
      if (!clients.has(res)) return;
      const payload = projectEvent ? projectEvent(event, data) : data;
      if (!projectEvent || payload !== undefined) send(eventFrame(event, payload));
    };
    for (const fn of attachers) {
      // One module's failing snapshot must not drop the stream or the other modules' snapshots.
      Promise.resolve()
        .then(() => fn(sendTo, !!projectEvent))
        .catch((err) => console.error('sse attach failed:', err?.code ?? err?.name));
    }
  }

  function broadcast(event, data, options) {
    const frames = new Map();
    for (const { projectEvent, send } of clients.values()) {
      if (!frames.has(projectEvent)) {
        const payload = projectEvent ? projectEvent(event, data) : data;
        frames.set(projectEvent, !projectEvent || payload !== undefined ? eventFrame(event, payload) : null);
      }
      const frame = frames.get(projectEvent);
      if (frame !== null) send(frame);
    }
    for (const observe of observers) {
      try { observe(event, data, options); }
      catch (err) { console.error('event observer failed:', err?.code ?? err?.name); }
    }
  }

  function onBroadcast(fn) {
    observers.add(fn);
    return () => observers.delete(fn);
  }

  function closeAll() {
    for (const { close } of clients.values()) close();
  }

  function onAttach(fn) {
    attachers.push(fn);
  }

  // A workspace switch sets the modules up again; their old snapshot senders must go.
  function clearAttachers() {
    attachers.length = 0;
  }

  return { attach, broadcast, onBroadcast, closeAll, onAttach, clearAttachers, get size() { return clients.size; } };
}
