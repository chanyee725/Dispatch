// A shared SSE connection per project scope.
import { projectTransport } from './projectTransport.ts';

type Source = {
  addEventListener(type: string, fn: (e: Event) => void): void;
  close(): void;
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
  /** 2 (CLOSED) means the browser gave up and will not retry by itself. */
  readyState?: number;
};

export interface RetryOptions {
  /** First delay before reopening a closed stream, doubled each failed try up to `maxMs`. */
  baseMs?: number;
  maxMs?: number;
  signal?: AbortSignal;
}

const CLOSED = 2;

export interface EventsClient {
  /** Calls `fn` with the raw `data` of each event of `type`. Returns the unsubscribe function. */
  subscribe(type: string, fn: (data: string) => void): () => void;
  /** Like `subscribe`, but parses the JSON data; an event that does not parse is skipped. */
  subscribeJson<T>(type: string, fn: (event: T) => void): () => void;
  /**
   * Calls `fn(true)` whenever the stream is open (also right away when it already is, and after every
   * reconnect) and `fn(false)` on an error. Counts as a subscriber while registered.
   */
  onConnection(fn: (online: boolean) => void): () => void;
}

export function createEventsClient(open: () => Source | null, retry: RetryOptions = {}): EventsClient {
  const baseMs = retry.baseMs ?? 1000;
  const maxMs = retry.maxMs ?? 30000;
  let es: Source | null = null;
  let isOpen = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const handlers = new Map<string, Set<(data: string) => void>>();
  const watchers = new Set<(online: boolean) => void>();
  const wired = new Set<string>();

  const count = () => watchers.size + [...handlers.values()].reduce((n, s) => n + s.size, 0);

  const wire = (type: string) => {
    if (!es || wired.has(type)) return;
    wired.add(type);
    const source = es;
    source.addEventListener(type, (e) => {
      if (es !== source) return;
      const data = (e as MessageEvent<string>).data;
      for (const fn of [...(handlers.get(type) ?? [])]) fn(data);
    });
  };

  const drop = () => {
    es?.close();
    es = null;
    isOpen = false;
    wired.clear();
  };

  const ensure = () => {
    if (es || timer || retry.signal?.aborted) return;
    const src = open();
    if (!src) return;
    es = src;
    src.onopen = () => {
      if (es !== src) return;
      attempt = 0;
      isOpen = true;
      for (const fn of [...watchers]) fn(true);
    };
    src.onerror = () => {
      if (es !== src) return;
      isOpen = false;
      for (const fn of [...watchers]) fn(false);
      if (src.readyState !== CLOSED) return;
      drop();
      const delay = Math.min(baseMs * 2 ** attempt, maxMs);
      attempt++;
      timer = setTimeout(() => {
        timer = null;
        if (count() > 0) ensure();
      }, delay);
    };
    for (const type of handlers.keys()) wire(type);
  };

  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    attempt = 0;
    drop();
  };

  const release = () => { if (count() === 0) stop(); };
  retry.signal?.addEventListener('abort', () => {
    stop();
    handlers.clear();
    watchers.clear();
  }, { once: true });

  const subscribe = (type: string, fn: (data: string) => void) => {
    let set = handlers.get(type);
    if (!set) handlers.set(type, (set = new Set()));
    set.add(fn);
    ensure();
    wire(type);
    return () => {
      set.delete(fn);
      if (set.size === 0 && handlers.get(type) === set) handlers.delete(type);
      release();
    };
  };

  return {
    subscribe,
    subscribeJson: <T>(type: string, fn: (event: T) => void) =>
      subscribe(type, (data) => {
        let e: T;
        try {
          e = JSON.parse(data) as T;
        } catch {
          return;
        }
        fn(e);
      }),
    onConnection(fn) {
      watchers.add(fn);
      ensure();
      if (isOpen) fn(true);
      return () => {
        watchers.delete(fn);
        release();
      };
    },
  };
}

/** Adapts fetch to the shared client's open/message/close interface. */
export function fetchEventSource(request: (signal: AbortSignal) => Promise<Response>): Source {
  const controller = new AbortController();
  const target = new EventTarget();
  const source: Source = {
    readyState: 0,
    onopen: null,
    onerror: null,
    addEventListener: target.addEventListener.bind(target),
    close() {
      source.readyState = CLOSED;
      controller.abort();
    },
  };

  async function read() {
    const { signal } = controller;
    const response = await request(signal);
    if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Event stream unavailable');
    }
    signal.throwIfAborted();
    source.readyState = 1;
    source.onopen?.(new Event('open'));
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    let buffer = '';
    let type = '';
    let data: string[] = [];
    const decoder = new TextDecoder();
    try {
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done || signal.aborted) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const newline = /\r\n|\r|\n/g;
        let start = 0;
        for (let match = newline.exec(buffer); match; match = newline.exec(buffer)) {
          // A CR at the end of a chunk may be the first half of CRLF.
          if (match[0] === '\r' && newline.lastIndex === buffer.length) break;
          const line = buffer.slice(start, match.index);
          start = newline.lastIndex;
          if (!line) {
            if (data.length) target.dispatchEvent(new MessageEvent(type || 'message', { data: data.join('\n') }));
            type = '';
            data = [];
          } else {
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
            if (field === 'event') type = value;
            if (field === 'data') data.push(value);
          }
          if (signal.aborted) break;
        }
        buffer = buffer.slice(start);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  void read().catch(() => {}).finally(() => {
    if (controller.signal.aborted) return;
    source.readyState = CLOSED;
    source.onerror?.(new Event('error'));
  });
  return source;
}

function openEvents(request: typeof projectTransport.shellFetch) {
  return typeof window === 'undefined' ? null : fetchEventSource(signal =>
    request('/api/events', { headers: { accept: 'text/event-stream' }, cache: 'no-store', signal }),
  );
}

/** Shell events, including shared preferences, always follow the document server. */
export const shellEvents: EventsClient = createEventsClient(() => openEvents(projectTransport.shellFetch));

function eventClient(scope: ReturnType<typeof projectTransport.scope>): EventsClient {
  if (scope.remote) return createEventsClient(() => openEvents(scope.fetch), { signal: scope.signal });
  // Reuse the document stream for the local board, but release its handlers when the board changes project.
  const scoped = (subscribe: () => () => void) => {
    if (scope.signal.aborted) return () => {};
    const off = subscribe();
    const release = () => {
      scope.signal.removeEventListener('abort', release);
      off();
    };
    scope.signal.addEventListener('abort', release, { once: true });
    return release;
  };
  return {
    subscribe: (type, fn) => scoped(() => shellEvents.subscribe(type, fn)),
    subscribeJson: (type, fn) => scoped(() => shellEvents.subscribeJson(type, fn)),
    onConnection: (fn) => scoped(() => shellEvents.onConnection(fn)),
  };
}

let scope = projectTransport.scope();
let client = eventClient(scope);
function currentClient() {
  const active = projectTransport.scope();
  if (scope !== active) {
    scope = active;
    client = eventClient(active);
  }
  return client;
}

export const events: EventsClient = {
  subscribe: (type, fn) => currentClient().subscribe(type, fn),
  subscribeJson: (type, fn) => currentClient().subscribeJson(type, fn),
  onConnection: (fn) => currentClient().onConnection(fn),
};
