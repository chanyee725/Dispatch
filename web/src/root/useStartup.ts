import { useEffect } from 'react';
import { api } from '../api';

/** On first render: the project's name, shown top-left. */
export function useStartup(setProjectName: (name: string | null) => void) {
  useEffect(() => {
    let mounted = true;
    api.shellInfo().then((i) => {
      if (mounted) setProjectName(i.project || i.workspace || null);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [setProjectName]);
}
