import type { BoardSnapshot } from '../dispatch/types.ts';

type ConnectionIdentity = { version: string; protocol: number; instanceId: string };

export type ServiceProject = {
  name: string;
  port: number;
  current: boolean;
  sessionCount?: number | null;
  waitingCount?: number | null;
  identity?: ConnectionIdentity | null;
};

const validPort = (port: unknown): port is number =>
  typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;

function parseIdentity(value: unknown): ConnectionIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const { version, protocol, instanceId } = value as Partial<ConnectionIdentity>;
  if (typeof version !== 'string' || !/^[\w.+-]+$/.test(version) ||
      typeof protocol !== 'number' || !Number.isSafeInteger(protocol) || protocol < 1 ||
      typeof instanceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(instanceId)) return null;
  return { version, protocol, instanceId };
}

export function serviceProjects(value: unknown): ServiceProject[] {
  const projects = (value as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(projects)) return [];
  const byPort = new Map<number, ServiceProject | null>();
  for (const p of projects) {
    if (!p || !validPort(p.port) || typeof p.name !== 'string' || !p.name || typeof p.current !== 'boolean') continue;
    byPort.set(p.port, byPort.has(p.port) ? null : {
      name: p.name,
      port: p.port,
      current: p.current,
      sessionCount: Number.isSafeInteger(p.sessionCount) && p.sessionCount >= 0 ? p.sessionCount : null,
      waitingCount: Number.isSafeInteger(p.waitingCount) && p.waitingCount >= 0 ? p.waitingCount : null,
      identity: p.identity === undefined ? undefined : parseIdentity(p.identity),
    });
  }
  return [...byPort.values()].filter(p => p !== null);
}

export function serviceAddress(shellOrigin: string, project: ServiceProject): string | null {
  const shell = new URL(shellOrigin);
  if (!validPort(project.port)) return null;
  const shellPort = Number(shell.port || (shell.protocol === 'https:' ? 443 : 80));
  if (project.current) return project.port === shellPort ? new URL('/#board', shell).href : null;
  if (shell.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(shell.hostname) ||
      !shell.port || project.port === 80 || project.port === shellPort) return null;
  shell.port = String(project.port);
  return new URL('/#board', shell).href;
}

type Remote = { origin: string; target: ConnectionIdentity; source: ConnectionIdentity };
type Verify = (remote: Remote, signal: AbortSignal) => Promise<BoardSnapshot | null>;
export type Selection = { kind: 'selected'; remote: Remote; snapshot: BoardSnapshot } | { kind: 'selected'; remote: null; snapshot?: never };
type Pick = Selection | { kind: 'ignored' } | { kind: 'incompatible' | 'unavailable'; href: string };

const sameVersion = (a: ConnectionIdentity, b: ConnectionIdentity) => a.version === b.version && a.protocol === b.protocol;
const sameIdentity = (a?: ConnectionIdentity | null, b?: ConnectionIdentity | null) =>
  a && b && sameVersion(a, b) && a.instanceId === b.instanceId;

export function createProjectPicker(shellOrigin: string, registered: () => readonly ServiceProject[], verify: Verify) {
  let pending: AbortController | undefined;
  const shellPort = Number(new URL(shellOrigin).port);
  const cancel = () => { pending?.abort(); pending = undefined; };
  return {
    cancel,
    async pick(port: number): Promise<Pick> {
      cancel();
      const entries = registered();
      const project = entries.find(p => p.port === port);
      const href = project && serviceAddress(shellOrigin, project);
      if (!project || !href) return { kind: 'ignored' };
      if (project.current) return { kind: 'selected', remote: null };
      const target = project.identity;
      if (target === undefined) return { kind: 'incompatible', href };
      const source = entries.find(p => p.current && p.port === shellPort)?.identity;
      if (!source || !target || source.instanceId === target.instanceId) return { kind: 'unavailable', href };
      if (!sameVersion(source, target)) return { kind: 'incompatible', href };

      const remote = { origin: new URL(href).origin, target, source };
      const request = pending = new AbortController();
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
      let snapshot: BoardSnapshot | null = null;
      try {
        snapshot = await verify(remote, signal);
      } catch {
        // A failed CORS request can mean an unavailable server or a replaced registration.
      }
      if (request.signal.aborted) return { kind: 'ignored' };
      pending = undefined;
      const fresh = registered();
      const destination = fresh.find(p => !p.current && p.port === port && p.name === project.name);
      if (!destination) return { kind: 'ignored' };
      const document = fresh.find(p => p.current && p.port === shellPort);
      return snapshot && !signal.aborted && sameIdentity(destination.identity, target) && sameIdentity(document?.identity, source)
        ? { kind: 'selected', remote, snapshot }
        : { kind: 'unavailable', href };
    },
  };
}

// The matching server table in server/dispatch/routes.js remains the authority.
const remoteRoutes: Record<string, readonly RegExp[]> = {
  GET: [
    /^\/api\/(info|dispatch|state|events|tasks|tickets|timeline|usage|limits|branches|prs|issues)$/,
    /^\/api\/branches\/(live|tree)$/,
    /^\/api\/workspace\/(projects|pr-tracking)$/,
    /^\/api\/sessions\/[\w-]+\/(messages|live|diff)$/,
  ],
  POST: [
    /^\/api\/sessions(\/(clear|clear-done))?$/,
    /^\/api\/sessions\/[\w-]+\/(message|interrupt|kill|remove|permission)$/,
    /^\/api\/tasks\/[\w-]+\/park$/,
    /^\/api\/tickets\/[\w-]+\/resume$/,
  ],
};

const fetchRequest: typeof fetch = (input, init) => fetch(input, init);
function fetchRemote(request: typeof fetch, remote: Remote, path: string, init?: RequestInit) {
  const url = new URL(path, remote.origin);
  const method = init?.method ?? 'GET';
  if (!path.startsWith('/api/') || url.origin !== remote.origin ||
      !Object.hasOwn(remoteRoutes, method) || !remoteRoutes[method].some(route => route.test(url.pathname))) {
    throw new TypeError('Route is unavailable in a remote project');
  }
  const headers = new Headers({
    'x-dispatch': '1',
    'x-dispatch-version': remote.target.version,
    'x-dispatch-protocol': String(remote.target.protocol),
    'x-dispatch-instance': remote.target.instanceId,
    'x-dispatch-source-instance': remote.source.instanceId,
  });
  const accept = new Headers(init?.headers).get('accept');
  if (accept) headers.set('accept', accept);
  if (init?.body != null) headers.set('content-type', 'application/json');
  return request(url.href, {
    method, headers, body: init?.body, signal: init?.signal,
    mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
}

/** The board state GET passes the same origin and instance gates as remote actions and SSE. */
export const verifyProject: Verify = async (remote, signal) => {
  const response = await fetchRemote(fetchRequest, remote, '/api/state', { signal });
  if (!response.ok) return null;
  const snapshot: BoardSnapshot | null = await response.json();
  return Array.isArray(snapshot?.sessions) && Array.isArray(snapshot.tasks) &&
    Array.isArray(snapshot.tickets) && Array.isArray(snapshot.roles) &&
    Array.isArray(snapshot.perms) && Array.isArray(snapshot.models) &&
    typeof snapshot.project?.name === 'string' && snapshot.providers && snapshot.limits && snapshot.settings?.guard
    ? snapshot : null;
};

export type ProjectScope = {
  readonly generation: number;
  readonly remote: Remote | null;
  readonly signal: AbortSignal;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
};

export function createProjectTransport(request: typeof fetch = fetchRequest) {
  let controller: AbortController;

  function makeScope(generation: number, remote: Remote | null): ProjectScope {
    controller = new AbortController();
    const { signal } = controller;
    return {
      generation, remote, signal,
      async fetch(path, init) {
        signal.throwIfAborted();
        const method = (init?.method ?? 'GET').toUpperCase();
        // Navigation owns reads. A dispatched mutation stays with the server it was sent to.
        const read = method === 'GET' || method === 'HEAD';
        const requestSignal = read ? (init?.signal ? AbortSignal.any([signal, init.signal]) : signal) : init?.signal;
        requestSignal?.throwIfAborted();
        const options = { ...init, signal: requestSignal };
        try {
          const result = remote ? await fetchRemote(request, remote, path, options) : await request(path, options);
          requestSignal?.throwIfAborted();
          signal.throwIfAborted();
          return result;
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
      },
    };
  }

  let active = makeScope(0, null);
  return {
    scope: () => active,
    activate(remote: Remote | null) {
      const previous = controller;
      active = makeScope(active.generation + 1, remote);
      previous.abort();
      return active;
    },
    shellFetch: (path: string, init?: RequestInit) => request(path, init),
  };
}

export const projectTransport = createProjectTransport();
