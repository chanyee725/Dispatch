// The browser paints the first frame. Shared preferences then update the theme across project servers.
import { api, type UserDefaultsStatus } from './api';
import { shellEvents } from './lib/events';
import { themeStore, setThemePref, type ThemePref } from './theme';

type Client = Pick<typeof api, 'userDefaults' | 'setUserDefaults'>;

const FILE_THEMES = new Set<ThemePref>(['system', 'light', 'dark']);

/** Starts the sync once per page; returns a stop function (tests). Fails quietly: an older server has no such route. */
export function startThemeSync(client: Client = api) {
  let last: ThemePref | null = null;
  let stopped = false;
  let unsub: (() => void) | null = null;
  let streamed = false;
  let hadSharedTheme = false;
  const apply = (r: UserDefaultsStatus) => {
    if (r.sharedFile ? r.sharedError : r.error) return;
    const saved = r.values.theme;
    if (saved && FILE_THEMES.has(saved)) {
      hadSharedTheme = true;
      last = saved;
      setThemePref(saved);
    } else if (hadSharedTheme) {
      hadSharedTheme = false;
      last = 'system';
      setThemePref('system');
    }
  };
  const stopEvents = shellEvents.subscribeJson<UserDefaultsStatus>('user-defaults', (r) => {
    streamed = true;
    apply(r);
  });
  void client
    .userDefaults()
    .then((r) => {
      if (!stopped && !streamed) apply(r);
    })
    .catch(() => {})
    .finally(() => {
      if (stopped) return;
      last = themeStore.getSnapshot().pref;
      unsub = themeStore.subscribe(() => {
        const pref = themeStore.getSnapshot().pref;
        if (pref === last || !FILE_THEMES.has(pref)) return;
        last = pref;
        void client.setUserDefaults({ theme: pref as 'system' | 'light' | 'dark' }).catch(() => {});
      });
    });
  return () => {
    stopped = true;
    stopEvents();
    unsub?.();
  };
}
