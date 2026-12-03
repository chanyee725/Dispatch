import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { useDispatch } from '../dispatch/store';
import type { ProjectList } from '../dispatch/useProjectList';
import type { ProjectScope } from '../lib/projectTransport';
import { followHash } from '../live/store';
import { agentFromHash, boardHash, parseBoardHash, withAgent, type BoardExtra, type Section } from '../projectNav';
import { historyOwner, replaceProjectHash, withoutProjectScope } from './hashRoute';

type HashNavigationProps = {
  scope: ProjectScope;
  projectList: ProjectList;
  setSection: Dispatch<SetStateAction<Section>>;
  setBoardExtra: (extra: BoardExtra) => void;
};

/** Restores a history entry using only the selected server's board snapshot and folder list. */
export function ProjectHistory({ scope, projectList, setSection, setBoardExtra }: HashNavigationProps) {
  const owner = historyOwner(scope);
  const ready = useDispatch(s => s.ready);
  const sessions = useDispatch(s => s.sessions);
  const board = useRef({ ready, sessions, projectList });
  board.current = { ready, sessions, projectList };
  const pending = useRef<string | null>(null);

  const resolve = useCallback(() => {
    const hash = pending.current;
    if (hash === null || hash !== window.location.hash || scope.signal.aborted) return;
    const route = parseBoardHash(hash);
    const folder = route?.folder;
    const sid = agentFromHash(hash);
    const { ready, sessions, projectList: [projects, listState] } = board.current;
    const waitFolder = typeof folder === 'string' && listState !== 'ready';
    const invalidFolder = typeof folder === 'string' && !waitFolder && !projects.some(project => project.path === folder);
    const waitSession = sid !== null && !ready;
    const hasSession = sid !== null && !waitSession && sessions.some(session => session.id === sid);
    const clean = withoutProjectScope(hash, { folder: invalidFolder, agent: sid !== null && !waitSession && !hasSession });
    replaceProjectHash(clean, owner);
    pending.current = waitFolder || waitSession ? clean : null;
    const tab = route?.tab ?? 'sessions';
    const restoredFolder = waitFolder || invalidFolder ? undefined : folder;
    setSection(old => old.tab === tab && old.folder === restoredFolder ? old : { kind: 'board', tab, folder: restoredFolder });
    followHash(hasSession ? sid : null);
  }, [owner, scope, setSection]);

  useEffect(() => {
    const follow = () => {
      if (scope.signal.aborted) return;
      const { location, history } = window;
      const entryOwner: unknown = history.state?.dispatchProject;
      const hash = entryOwner != null && entryOwner !== owner
        ? withoutProjectScope(location.hash, { folder: true, agent: true })
        : location.hash;
      const route = parseBoardHash(hash);
      // Consume the one-shot view before validating the folder and session. The same normalized hash
      // stays pending until those responses arrive.
      const normalized = route?.extra ? hash.replace(/^#board=[^&]*/, '#board')
        : hash && !route ? withAgent(boardHash({ tab: 'sessions' }), agentFromHash(hash)) : hash;
      replaceProjectHash(normalized, owner);
      pending.current = normalized;
      resolve();
      if (route?.extra) setBoardExtra(route.extra);
    };
    follow();
    window.addEventListener('hashchange', follow);
    window.addEventListener('popstate', follow);
    return () => {
      window.removeEventListener('hashchange', follow);
      window.removeEventListener('popstate', follow);
    };
  }, [owner, resolve, scope, setBoardExtra]);

  useEffect(resolve, [ready, sessions, projectList, resolve]);
  return null;
}
