import { useEffect, useState } from 'react';
import { projectsApi, type ProjectInfo } from '../api';
import type { ProjectScope } from '../lib/projectTransport';

export type ListState = 'loading' | 'ready' | 'failed';
export type ProjectList = [projects: ProjectInfo[], state: ListState];
const empty: ProjectList = [[], 'loading'];

/** Project folders of the workspace, with whether the first answer is in. A failed refresh keeps the last list. */
export function useProjectList(scope: ProjectScope): ProjectList {
  const [data, setData] = useState<{ scope: ProjectScope; result: ProjectList } | null>(null);
  useEffect(() => {
    let mounted = true;
    const load = () => {
      if (scope.signal.aborted) return;
      void projectsApi.projects().then(
        (d) => {
          if (mounted && !scope.signal.aborted) setData({ scope, result: [d.projects, 'ready'] });
        },
        () => {
          if (mounted && !scope.signal.aborted) {
            setData(old => old?.scope === scope && old.result[1] === 'ready' ? old : { scope, result: [[], 'failed'] });
          }
        },
      );
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [scope]);
  return data?.scope === scope ? data.result : empty;
}
