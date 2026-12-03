import { useEffect, useMemo, useRef, useState } from 'react';
import { createProjectPicker, projectTransport, serviceProjects, verifyProject, type Selection, type ServiceProject } from '../lib/projectTransport';

const REFRESH_MS = 15_000;
type Feedback = { port: number; kind: 'checking' } | { port: number; kind: 'incompatible' | 'unavailable'; href: string };

export function useServiceProjects(origin: string, select: (selection: Selection) => void) {
  const registry = useRef<ServiceProject[]>([]);
  const [projects, setProjects] = useState<ServiceProject[] | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const picker = useMemo(() => createProjectPicker(origin, () => registry.current, verifyProject), [origin]);
  const latest = useRef(0);

  useEffect(() => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
        const response = await projectTransport.shellFetch('/api/service-projects', { cache: 'no-store', redirect: 'error', signal });
        if (response.ok) {
          const value: unknown = await response.json();
          signal.throwIfAborted();
          if (Array.isArray((value as { projects?: unknown } | null)?.projects)) {
            registry.current = serviceProjects(value);
            setProjects(registry.current);
          }
        } else if (response.status === 404) {
          registry.current = [];
          setProjects(registry.current);
        }
      } catch {
        // A transient failure keeps the last verified rows, including the current scroll anchor.
      } finally {
        if (!lifetime.signal.aborted) timer = setTimeout(refresh, REFRESH_MS);
      }
    }
    void refresh();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
      picker.cancel();
      latest.current++;
    };
  }, [picker]);

  async function pick(port: number) {
    const request = ++latest.current;
    setFeedback({ port, kind: 'checking' });
    const result = await picker.pick(port);
    if (request !== latest.current) return;
    if (result.kind === 'selected') select(result);
    setFeedback(result.kind === 'unavailable' || result.kind === 'incompatible' ? { port, ...result } : null);
  }

  return { projects, feedback, pick };
}

export type ServiceProjects = ReturnType<typeof useServiceProjects>;
