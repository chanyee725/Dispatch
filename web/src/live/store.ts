// Which agent's live view is open (E559, #728; docs/design/agent-live-view.md §5). A tiny module store, so the
// sidebar, the document margin, the board and the diagram overlay can all call openAgentLive() without a provider.
// The open sid is mirrored into the URL hash (`#file=…&agent=<sid>`, or `#agent=<sid>` with no file) with
// replaceState, so a reload keeps the panel. The sid is an opaque hub id: no personal data in the URL.
import { useSyncExternalStore } from 'react';
import { returnToOrigin } from './origin.ts';

export type LiveFrom = 'sidebar' | 'doc' | 'board' | 'node' | 'palette' | 'sheet';

import { withAgent } from '../projectNav.ts';
export { agentFromHash, withAgent } from '../projectNav.ts';

let target: string | null = null;
let trigger: HTMLElement | null = null;
/** The path the panel head shows before the agent's name (#942), e.g. ['대시보드', '실행 중인 세션']. */
let trail: readonly string[] = [];
let chatRequest: { requestId?: string } | null = null;
let sheets = 0;
const subs = new Set<() => void>();
const notify = () => {
  for (const f of subs) f();
};

function writeHash(sid: string | null) {
  if (typeof window === 'undefined') return;
  const { pathname, search, hash } = window.location;
  const next = withAgent(hash, sid);
  if (next === hash) return;
  window.history.replaceState(window.history.state ?? { drawing: 1 }, '', `${pathname}${search}${next}`);
}

/** The shell has already checked this history entry against the selected project's session list. */
export function followHash(sid: string | null): void {
  if (sid === target) return;
  target = sid;
  trigger = null;
  trail = [];
  chatRequest = null;
  notify();
}

/** Opens the live view of `sid`. Opening the one already open closes it (a toggle from the same trigger). */
export function openAgentLive(sid: string, opts: { trigger?: HTMLElement | null; from?: LiveFrom; trail?: readonly string[]; chat?: { requestId?: string } } = {}): void {
  if (!sid) return;
  if (target === sid && opts.from !== 'sheet' && !opts.chat) return closeAgentLive();
  target = sid;
  chatRequest = opts.chat ?? null;
  trigger = opts.trigger !== undefined ? opts.trigger : (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  trail = opts.trail ?? [];
  writeHash(sid);
  notify();
}

/**
 * Closes the panel and gives focus back to the trigger that opened it (when it is still on the page): scrolled into
 * view when off screen, and its card flashes once (#942, origin.ts).
 */
export function closeAgentLive(): void {
  if (!target) return;
  target = null;
  chatRequest = null;
  const back = trigger;
  trigger = null;
  trail = [];
  writeHash(null);
  notify();
  if (back?.isConnected) requestAnimationFrame(() => returnToOrigin(back));
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

export const useAgentLiveChatRequest = () => useSyncExternalStore(subscribe, () => chatRequest);
export const getLiveTarget = () => target;
const readTrail = () => trail;
const readSheets = () => sheets > 0;

/** Which sid is open (for aria-expanded on triggers), null when closed. */
export const useAgentLiveTarget = () => useSyncExternalStore(subscribe, getLiveTarget, getLiveTarget);
/** The open panel's path (empty when opened from somewhere without one, e.g. a reload or the address bar). */
export const useAgentLiveTrail = () => useSyncExternalStore(subscribe, readTrail, readTrail);

/**
 * A modal session sheet (SessionSheet) is open: the panel hides under it and shows again when it closes.
 * Returns the function that marks it closed.
 */
export function holdForSheet(): () => void {
  sheets++;
  notify();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    sheets--;
    notify();
  };
}

export const useSheetOpen = () => useSyncExternalStore(subscribe, readSheets, readSheets);

/** Clear the project panel without changing the shell hash or restoring focus to its old row. */
export function clearLiveTarget() {
  target = null;
  trigger = null;
  trail = [];
  chatRequest = null;
  notify();
}

/** Tests only. */
export function resetLiveStore() {
  target = null;
  trigger = null;
  trail = [];
  sheets = 0;
  notify();
}
