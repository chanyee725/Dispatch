export type ServiceProject = {
  name: string;
  port: number;
  current: boolean;
  sessionCount?: number | null;
  instanceId?: string;
  protocol?: number;
  appVersion?: string;
};

const validPort = (port: unknown): port is number =>
  typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;

const validInstance = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id);
const validProtocol = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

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
      instanceId: validInstance(p.instanceId) ? p.instanceId : undefined,
      protocol: validProtocol(p.protocol) ? p.protocol : undefined,
      appVersion: typeof p.appVersion === 'string' ? p.appVersion : undefined,
    });
  }
  return [...byPort.values()].filter(p => p !== null);
}

export function serviceAddress(shellOrigin: string, project: ServiceProject): string | null {
  const shell = new URL(shellOrigin);
  if (!validPort(project.port)) return null;
  const shellPort = Number(shell.port || (shell.protocol === 'https:' ? 443 : 80));
  if (project.current) return project.port === shellPort ? new URL('/#board', shell).href : null;
  if (shell.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(shell.hostname) || project.port === shellPort) return null;
  shell.port = String(project.port);
  shell.hash = 'board';
  return shell.href;
}

type Remote = { origin: string; instanceId: string };
type Verification = 'verified' | 'incompatible' | 'unavailable';
type Verify = (project: ServiceProject, origin: string, signal: AbortSignal) => Promise<Verification>;
export type Selection = { kind: 'selected'; project: ServiceProject; remote: Remote | null };
type Pick = Selection | { kind: 'ignored' } | { kind: 'incompatible' | 'unavailable'; href: string };

export function createProjectPicker(shellOrigin: string, registered: () => readonly ServiceProject[], verify: Verify) {
  let pending: AbortController | undefined;
  const cancel = () => { pending?.abort(); pending = undefined; };
  return {
    cancel,
    async pick(port: number): Promise<Pick> {
      cancel();
      const project = registered().find(p => p.port === port);
      const href = project && serviceAddress(shellOrigin, project);
      if (!project || !href) return { kind: 'ignored' };
      if (project.current) return { kind: 'selected', project, remote: null };

      const request = pending = new AbortController();
      const origin = new URL(href).origin;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
      let outcome: Verification;
      try {
        outcome = await verify(project, origin, signal);
        signal.throwIfAborted();
      } catch {
        outcome = 'unavailable';
      }
      if (request.signal.aborted) return { kind: 'ignored' };
      pending = undefined;
      const fresh = registered().find(p => p.port === port);
      if (!fresh || fresh.current || fresh.name !== project.name || fresh.instanceId !== project.instanceId ||
          fresh.protocol !== project.protocol || fresh.appVersion !== project.appVersion) return { kind: 'ignored' };
      if (outcome === 'verified' && project.instanceId) {
        return { kind: 'selected', project, remote: { origin, instanceId: project.instanceId } };
      }
      return { kind: outcome === 'incompatible' ? 'incompatible' : 'unavailable', href };
    },
  };
}

const dispatchHeader = 'x-dispatch';
const instanceHeader = 'x-dispatch-instance';
const crossOrigin = { credentials: 'omit', redirect: 'error', cache: 'no-store' } as const;

// Provisional wire contract. The registry is the authority for which instance a row represents.
const handshakePath = '/api/project-switch';
type Handshake = { protocol?: unknown; appVersion?: unknown; instanceId?: unknown; protected?: unknown };

export const verifyProject: Verify = async (project, origin, signal) => {
  const headers = { [dispatchHeader]: '1' };
  const shell = await fetch(handshakePath, { headers, cache: 'no-store', redirect: 'error', signal });
  if (!shell.ok) return 'unavailable';
  const local: Handshake | null = await shell.json();
  if (!local || !validProtocol(local.protocol) || typeof local.appVersion !== 'string' || !local.appVersion) return 'unavailable';
  if ((project.protocol !== undefined && project.protocol !== local.protocol) ||
      (project.appVersion !== undefined && project.appVersion !== local.appVersion)) return 'incompatible';

  const response = await fetch(origin + handshakePath, { ...crossOrigin, headers, signal });
  if (response.status === 404 || response.status === 426) return 'incompatible';
  if (!response.ok) return 'unavailable';
  const peer: Handshake | null = await response.json();
  if (!peer || !validProtocol(peer.protocol) || typeof peer.appVersion !== 'string' || !peer.appVersion) return 'unavailable';
  if (peer.protocol !== local.protocol || peer.appVersion !== local.appVersion) return 'incompatible';
  return peer.protected === true && validInstance(peer.instanceId) && peer.instanceId === project.instanceId ? 'verified' : 'unavailable';
};

export type ProjectScope = {
  readonly generation: number;
  readonly remote: Remote | null;
  readonly signal: AbortSignal;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
};

const fetchRequest: typeof fetch = (input, init) => fetch(input, init);

export function createProjectTransport(request: typeof fetch = fetchRequest) {
  let controller: AbortController;

  function makeScope(generation: number, remote: Remote | null): ProjectScope {
    controller = new AbortController();
    const { signal } = controller;
    return {
      generation, remote, signal,
      async fetch(path, init) {
        const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        combined.throwIfAborted();
        if (!remote) {
          const result = await request(path, { ...init, signal: combined });
          combined.throwIfAborted();
          return result;
        }
        const url = new URL(path, remote.origin);
        if (!path.startsWith('/api/') || url.origin !== remote.origin ||
            !url.pathname.startsWith('/api/') || /^\/api\/(providers|user-defaults|chats|service-projects)(\/|$)/.test(decodeURIComponent(url.pathname))) {
          throw new TypeError('Route is unavailable in a remote project');
        }
        const headers = new Headers(init?.headers);
        headers.set(dispatchHeader, '1');
        headers.set(instanceHeader, remote.instanceId);
        const result = await request(url.href, { ...init, ...crossOrigin, headers, signal: combined });
        combined.throwIfAborted();
        return result;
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
