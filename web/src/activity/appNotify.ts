// Browser-only category preferences, stored in this tab's origin.
import { useSyncExternalStore } from 'react';
import { parseOff, type ToastCategory } from './appEvents';

const KEY = 'drawing:toast-off';
const prefSubs = new Set<() => void>();

let off: Set<ToastCategory> | null = null;
const readOff = () => (off ??= parseOff(typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY)));

export const categoryOn = (c: ToastCategory) => !readOff().has(c);

export function setCategoryOn(c: ToastCategory, on: boolean) {
  const next = new Set(readOff());
  if (on) next.delete(c);
  else next.add(c);
  off = next;
  localStorage.setItem(KEY, JSON.stringify([...next]));
  prefSubs.forEach((f) => f());
}

/** The off set, for the settings switches. */
export const useToastOff = () =>
  useSyncExternalStore(
    (f) => {
      prefSubs.add(f);
      return () => prefSubs.delete(f);
    },
    readOff,
    readOff,
  );
