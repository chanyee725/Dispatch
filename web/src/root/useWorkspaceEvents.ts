import { useEffect } from 'react';
import { events } from '../lib/events';
import { useProjectScope } from './ProjectScope';

// The server now runs in another folder: everything on screen belongs to the old one, so start over.
const reloadForWorkspace = () => window.location.assign('/');

/** Another tab switched the server to another folder (E554): reload. */
export function useWorkspaceEvents() {
  const scope = useProjectScope();
  useEffect(() => {
    if (scope.remote) return;
    return events.subscribeJson('workspace-switch', reloadForWorkspace);
  }, [scope]);
}
