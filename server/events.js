// Server-Sent Events hub shared by all modules: hub.broadcast(event, data).
// hub.onAttach(fn) runs fn(sendTo, filtered) for each new client, so a module can send it a first snapshot.

function eventFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function createHub() {
  const clients = new Map();
  const attachers = [];
  const observers = new Set();

  function attach(req, res, projectEvent = null) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    clients.set(res, projectEvent);
    const sendTo = (event, data) => {
      if (!clients.has(res)) return;
      const payload = projectEvent ? projectEvent(event, data) : data;
      if (!projectEvent || payload !== undefined) res.write(eventFrame(event, payload));
    };
    for (const fn of attachers) {
      // One module's failing snapshot must not drop the stream or the other modules' snapshots.
      Promise.resolve()
        .then(() => fn(sendTo, !!projectEvent))
        .catch((err) => console.error('sse attach failed:', err?.code ?? err?.name));
    }
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
  }

  function broadcast(event, data, options) {
    const frames = new Map();
    for (const [res, projectEvent] of clients) {
      if (!frames.has(projectEvent)) {
        const payload = projectEvent ? projectEvent(event, data) : data;
        frames.set(projectEvent, !projectEvent || payload !== undefined ? eventFrame(event, payload) : null);
      }
      const frame = frames.get(projectEvent);
      if (frame !== null) res.write(frame);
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
    for (const res of clients.keys()) res.end();
    clients.clear();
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
