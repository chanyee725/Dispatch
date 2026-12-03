import { boardHash, parseBoardHash, withAgent, type BoardSection } from '../projectNav.ts';
import type { ProjectScope } from '../lib/projectTransport.ts';

export const historyOwner = ({ remote }: ProjectScope) =>
  remote ? `${remote.origin}/${remote.target.instanceId}` : 'shell';

export function withoutProjectScope(hash: string, remove: { folder?: boolean; agent?: boolean }) {
  if (!remove.folder && !remove.agent) return hash;
  const parts = hash.replace(/^#/, '').split('&').filter(part => {
    const key = part.split('=', 1)[0];
    return !(remove.folder && key === 'folder') && !(remove.agent && key === 'agent');
  });
  return parts.some(Boolean) ? `#${parts.join('&')}` : '';
}

export function replaceProjectHash(hash: string, owner: string) {
  const { location, history } = window;
  if (hash === location.hash && history.state?.dispatchProject === owner) return;
  history.replaceState({ ...history.state, dispatchProject: owner }, '', location.pathname + location.search + hash);
}

export const setBoardHash = (b: BoardSection, owner: string, sid: string | null, replace = false) => {
  const { location, history } = window;
  const hash = withAgent(boardHash(b), sid);
  if (replace || hash === location.hash) replaceProjectHash(hash, owner);
  else history.pushState({ drawing: 1, dispatchProject: owner }, '', location.pathname + location.search + hash);
};

/** The board route of the address this page opened with, if any. */
export const initialBoard = () => parseBoardHash(window.location.hash);
