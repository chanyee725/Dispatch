// Startup defaults stay in drawing.json. Shared preferences are migrated once to settings.json.
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ACCOUNT_KEYS, checkAccountLabel, cleanAccountLabels } from '../shared/dispatch/accounts.ts';
import { userDir } from './dispatch/paths.js';
import { isObj } from '../shared/is-obj.ts';
import { acquireBreak } from './lock.js';
import { NOTIFICATION_KEYS, SHARED_KEYS, seedSettings, selectKeys } from './dispatch/settings-migration.js';

export const SCHEMA_VERSION = 1;
export const THEMES = ['system', 'light', 'dark'];

/** Known top-level keys in the order they are written. Unknown keys follow in the order the file had them. */
export const KEY_ORDER = ['version', 'theme', 'workspace', 'port', 'prStatus', 'team', 'guard', 'modeProfiles', 'accountLabels', ...NOTIFICATION_KEYS, 'workspaces', 'lastWorkspace'];

const TEAM_INT = ['rotateLead', 'rotateOthers', 'maxChildren', 'maxLeadInbox', 'autoRemoveGraceSec', 'ctxHandoff', 'handoffMTokens', 'stuckFails', 'stuckSilentMinutes', 'stuckMismatchMinutes'];
const TEAM_NUM = ['stuckEtaRatio'];
const TEAM_BOOL = ['replyStyle', 'shareDeps', 'dropWorktrees', 'autoRemoveDone', 'autoRemoveFinishedLeads', 'autoRotateLong'];
const GUARD_NUM = ['five', 'seven', 'fable'];

export const BROKEN_MESSAGE = '~/.dispatch/drawing.json 파일을 읽지 못했어요. 파일을 고치거나 지우면 다시 저장할 수 있어요. 지금은 기본값을 써요.';

const SHARED_MESSAGE = '~/.dispatch/settings.json 파일을 읽지 못했어요. 파일을 고치면 다시 저장할 수 있어요.';
const LOCAL_KEYS = ['workspace', 'port', 'workspaces', 'lastWorkspace'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** ~/.dispatch/drawing.json for this HOME, or null when DRAWING_USER_DEFAULTS=off. */
export function defaultsFile(env = process.env) {
  if (env.DRAWING_USER_DEFAULTS === 'off') return null;
  return path.join(userDir(env), 'drawing.json');
}

/** `~/x` and `~` resolve against HOME; anything else is returned as it is. */
export function expandHome(p, env = process.env) {
  if (typeof p !== 'string') return p;
  const home = env.HOME || os.homedir();
  if (p === '~') return home;
  return p.startsWith('~/') ? path.join(home, p.slice(2)) : p;
}

const pick = (src, ok) => Object.fromEntries(Object.entries(src).filter(([k, v]) => ok(k, v)));

/**
 * The typed values a raw (parsed) file holds. A key with the wrong type counts as missing and is named
 * in `problems`, so one bad value does not throw away the rest.
 */
export function readValues(raw) {
  const v = {};
  const problems = [];
  const bad = (k) => problems.push(k);
  if (!isObj(raw)) return { values: v, problems };
  for (const key of NOTIFICATION_KEYS) {
    if (key in raw) typeof raw[key] === 'boolean' ? (v[key] = raw[key]) : bad(key);
  }
  if ('theme' in raw) THEMES.includes(raw.theme) ? (v.theme = raw.theme) : bad('theme');
  if ('workspace' in raw) typeof raw.workspace === 'string' && raw.workspace ? (v.workspace = raw.workspace) : raw.workspace !== null && bad('workspace');
  if ('port' in raw) Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? (v.port = raw.port) : raw.port !== null && bad('port');
  if ('prStatus' in raw) typeof raw.prStatus === 'boolean' ? (v.prStatus = raw.prStatus) : bad('prStatus');
  if ('team' in raw) {
    if (!isObj(raw.team)) bad('team');
    else {
      const t = pick(raw.team, (k, x) => (TEAM_INT.includes(k) && Number.isInteger(x)) || (TEAM_NUM.includes(k) && isNum(x)) || (TEAM_BOOL.includes(k) && typeof x === 'boolean'));
      if (isObj(raw.team.roleModels)) t.roleModels = pick(raw.team.roleModels, (_k, x) => typeof x === 'string' && x !== '');
      v.team = t;
    }
  }
  if ('guard' in raw) {
    if (!isObj(raw.guard)) bad('guard');
    else {
      const g = pick(raw.guard, (k, x) => GUARD_NUM.includes(k) && isNum(x) && x > 0 && x <= 1);
      if (isObj(raw.guard.openai)) g.openai = pick(raw.guard.openai, (k, x) => ['five', 'seven'].includes(k) && isNum(x) && x > 0 && x <= 1);
      v.guard = g;
    }
  }
  if ('workspaces' in raw) {
    if (!Array.isArray(raw.workspaces)) bad('workspaces');
    else v.workspaces = raw.workspaces.filter((w) => isObj(w) && typeof w.path === 'string' && w.path).map((w) => ({ path: w.path, name: typeof w.name === 'string' ? w.name : path.basename(w.path) }));
  }
  if ('lastWorkspace' in raw) typeof raw.lastWorkspace === 'string' && raw.lastWorkspace ? (v.lastWorkspace = raw.lastWorkspace) : raw.lastWorkspace !== null && bad('lastWorkspace');
  if ('accountLabels' in raw) isObj(raw.accountLabels) ? (v.accountLabels = cleanAccountLabels(raw.accountLabels)) : bad('accountLabels');
  // Harness profiles per mode (#748): kept as an object here; server/dispatch/mode-profiles.js checks the cells.
  if ('modeProfiles' in raw) isObj(raw.modeProfiles) ? (v.modeProfiles = raw.modeProfiles) : raw.modeProfiles !== null && bad('modeProfiles');
  return { values: v, problems };
}

/** The file text for `obj`: known keys in KEY_ORDER, then unknown keys in their own order, 2-space indent. */
export function serialize(obj) {
  const out = {};
  for (const k of KEY_ORDER) if (k in obj && obj[k] !== undefined) out[k] = obj[k];
  for (const k of Object.keys(obj)) if (!(k in out) && obj[k] !== undefined) out[k] = obj[k];
  return JSON.stringify(out, null, 2) + '\n';
}

/** Parses file text: { raw } or { error } for bad JSON or a non-object. */
function parse(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: 'not valid JSON' };
  }
  return isObj(raw) ? { raw } : { error: 'not a JSON object' };
}

/**
 * Reads the file synchronously (for `npm start` before the server exists). Missing file or
 * DRAWING_USER_DEFAULTS=off: empty values. Never throws.
 */
export function readDefaultsSync(env = process.env) {
  const file = defaultsFile(env);
  if (!file) return { values: {}, problems: [], error: null };
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { values: {}, problems: [], error: err.code === 'ENOENT' ? null : err.code ?? err.name };
  }
  const p = parse(text);
  return p.error ? { values: {}, problems: [], error: p.error } : { ...readValues(p.raw), error: null };
}

/** Distinguishes a replacement by rename even when size and mtime match. */
function signature(stat) {
  return `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
}

export class UserDefaults {
  /** A null file keeps the settings in memory. */
  constructor(file = defaultsFile(), { seed } = {}) {
    this.file = file;
    this.seed = seed;
    this.message = seed ? SHARED_MESSAGE : BROKEN_MESSAGE;
    this.raw = {};
    this.values = {};
    this.problems = [];
    this.error = null;
    this.sig = null;
    this.writing = Promise.resolve();
  }

  /** The Hub and notification callbacks need current values even outside HTTP requests. */
  currentSync() {
    if (!this.file) return this.values;
    let fd;
    try {
      const stat = lstatSync(this.file, { bigint: true });
      if (!stat.isFile()) throw Object.assign(new Error(), { code: 'EDEFAULTS' });
      if (signature(stat) === this.sig) return this.values;
      fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile()) throw Object.assign(new Error(), { code: 'EDEFAULTS' });
      const p = parse(readFileSync(fd, 'utf8'));
      this.sig = signature(opened);
      this.error = p.error ?? null;
      if (!p.error) this.setRaw(p.raw);
      else if (!this.seed) this.setRaw({});
    } catch (err) {
      this.sig = err.code === 'ENOENT' ? 'none' : null;
      this.error = err.code === 'ENOENT' ? null : err.code ?? err.name;
      if (!this.error || !this.seed) this.setRaw({});
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return this.values;
  }

  setRaw(raw) {
    this.raw = raw;
    ({ values: this.values, problems: this.problems } = readValues(raw));
  }

  async load() {
    this.currentSync();
    return this;
  }

  async current() {
    return this.currentSync();
  }

  status() {
    return {
      file: this.file ? (this.seed ? '~/.dispatch/settings.json' : '~/.dispatch/drawing.json') : null,
      values: this.values,
      error: this.error ? this.message : null,
      problems: this.problems,
    };
  }

  /**
   * A function patch computes nested changes from the latest values while holding the file mutex.
   * An omitted patch initializes the file if absent. Unknown disk keys survive writes.
   */
  update(patch) {
    const run = this.writing.catch(() => {}).then(async () => {
      if (!this.file) return this.applyUpdate(patch);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const release = await acquireBreak(this.file + '.lock');
      try {
        return await this.applyUpdate(patch);
      } finally {
        await release();
      }
    });
    this.writing = run;
    return run;
  }

  async applyUpdate(patch) {
    this.currentSync();
    if (this.error) throw Object.assign(new Error(this.message), { code: 'EDEFAULTS', status: 409 });
    const missing = this.sig === 'none';
    if (!patch && !missing) return this.values;
    const marker = this.seed ? path.join(path.dirname(this.file), '.settings-migrated') : null;
    const migrated = marker ? await lstat(marker).then(() => true, (err) => {
      if (err.code !== 'ENOENT') throw err;
      return false;
    }) : false;
    const seed = missing && this.seed && !migrated ? await this.seed() : null;
    const raw = seed?.values ?? this.raw;
    const values = seed ? readValues(raw).values : this.values;
    const changes = typeof patch === 'function' ? patch(values, raw) : patch;
    const next = { version: SCHEMA_VERSION, ...raw };
    for (const [key, value] of Object.entries(changes ?? {})) {
      if (value === undefined) continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
    if (this.file) {
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, serialize(next), { flag: 'wx', mode: 0o600 });
        await rename(tmp, this.file);
      } finally {
        await rm(tmp, { force: true });
      }
      this.currentSync();
      if (marker && !migrated) {
        await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
      }
    } else this.setRaw(next);
    seed?.afterWrite();
    return this.values;
  }
}

/**
 * Where `npm start` runs when the command line names no folder, and on which port.
 * Workspace: the file's `workspace`, else `lastWorkspace`. Port: DISPATCH_PORT, else DRAW_PORT (the older name), else the file's `port`, else fallback.
 */
export function startDefaults(values, env = process.env, fallbackPort = 4330) {
  const ws = values.workspace ?? values.lastWorkspace ?? null;
  return {
    workspaceDir: ws ? expandHome(ws, env) : null,
    port: Number(env.DISPATCH_PORT) || Number(env.DRAW_PORT) || values.port || fallbackPort,
  };
}

const PATCHABLE = new Set(['theme', 'workspace', 'port', 'prStatus', 'accountLabels']);

/**
 * Validates `accountLabels` from a patch: `{ <provider>: string | null }` (null or '' clears one label). Unknown
 * providers are refused. Returns the per-provider changes (null = clear). Throws status 400.
 */
export function checkAccountLabels(v) {
  const no = (msg) => {
    throw Object.assign(new Error(msg), { status: 400 });
  };
  if (!isObj(v)) no('accountLabels는 { claude, openai, gemini } 모양이에요');
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (!ACCOUNT_KEYS.includes(k)) no(`알 수 없는 연결이에요: ${k.slice(0, 20)}`);
    const r = checkAccountLabel(x);
    if (!r.ok) no(r.error);
    out[k] = r.value;
  }
  return out;
}

/** Applies per-provider label changes (null clears) to the current labels; null when none is left. */
export function mergeAccountLabels(cur, changes) {
  const next = { ...(cur || {}) };
  for (const [k, x] of Object.entries(changes)) {
    if (x === null) delete next[k];
    else next[k] = x;
  }
  return Object.keys(next).length ? next : null;
}

/** Validates a patch from the 설정 UI (theme, workspace, port, prStatus, accountLabels; null clears). Throws status 400. */
export function checkPatch(body) {
  const out = {};
  const no = (msg) => {
    throw Object.assign(new Error(msg), { status: 400 });
  };
  for (const [k, v] of Object.entries(isObj(body) ? body : {})) {
    if (!PATCHABLE.has(k)) continue;
    if (k === 'accountLabels') {
      out[k] = v === null ? null : checkAccountLabels(v);
      continue;
    }
    if (v === null) {
      out[k] = null;
      continue;
    }
    if (k === 'theme' && !THEMES.includes(v)) no('테마는 system, light, dark 중 하나예요');
    if (k === 'workspace' && (typeof v !== 'string' || !v.trim() || !(path.isAbsolute(v.trim()) || v.trim().startsWith('~')))) no('워크스페이스는 절대 경로나 ~/로 시작하는 경로로 넣어 주세요');
    if (k === 'port' && !(Number.isInteger(v) && v >= 1024 && v < 65536)) no('포트는 1024~65535 사이 숫자를 넣어 주세요');
    if (k === 'prStatus' && typeof v !== 'boolean') no('prStatus는 true나 false예요');
    out[k] = typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

/** Dispatch module entry (server/modules.js): GET/POST /api/user-defaults. Other modules use `defaults`. */
export async function setup(ctx, { file } = {}) {
  const defaults = new UserDefaults(file === undefined ? defaultsFile() : file);
  await defaults.load();
  if (defaults.error) console.error(`User defaults: ~/.dispatch/drawing.json unreadable (${defaults.error}); using built-in defaults.`);
  const settings = defaults.file ? new UserDefaults(path.join(path.dirname(defaults.file), 'settings.json'), {
    async seed() {
      const legacy = await defaults.current();
      if (defaults.error) throw Object.assign(new Error(BROKEN_MESSAGE), { code: 'EDEFAULTS', status: 409 });
      const home = file === undefined ? process.env.HOME : path.dirname(path.dirname(file));
      return seedSettings(ctx.workspaceDir, legacy, { expandHome: (p) => expandHome(p, { HOME: home }), readValues });
    },
  }) : defaults;
  if (settings !== defaults) {
    // Existing settings need only a read. The first writer rechecks under the migration lock.
    settings.currentSync();
    if (settings.sig === 'none') {
      await settings.update().catch((err) => {
        console.error('Dispatch settings migration:', err.code ?? err.name);
      });
    }
  }
  const status = () => {
    const local = defaults.status();
    if (settings === defaults) return local;
    const shared = settings.status();
    return {
      ...local,
      sharedFile: shared.file,
      sharedError: shared.error,
      values: { ...selectKeys(local.values, LOCAL_KEYS), ...selectKeys(shared.values, SHARED_KEYS) },
      problems: [...new Set([...local.problems.filter((key) => LOCAL_KEYS.includes(key)), ...shared.problems])],
    };
  };
  const reload = () => {
    defaults.currentSync();
    settings.currentSync();
    return status();
  };
  const publishedKeys = ['theme', 'prStatus', 'accountLabels'];
  const published = (values) => JSON.stringify(selectKeys(values, publishedKeys));
  let lastPublished = published(status().values);
  let timer;
  if (settings !== defaults) ctx.hub.onAttach((sendTo) => sendTo('user-defaults', reload()));
  const publish = (next) => {
    const hash = published(next.values);
    if (hash === lastPublished) return;
    lastPublished = hash;
    ctx.hub.broadcast('user-defaults', next);
  };
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req) => {
    let s = '';
    for await (const c of req) {
      s += c;
      if (s.length > 64 * 1024) throw Object.assign(new Error('too large'), { status: 413 });
    }
    try {
      return s ? JSON.parse(s) : {};
    } catch {
      throw Object.assign(new Error('invalid JSON'), { status: 400 });
    }
  };
  return {
    defaults,
    settings,
    listening() {
      if (settings === defaults) return;
      timer = setInterval(() => publish(reload()), 1000);
      timer.unref();
    },
    close() {
      clearInterval(timer);
    },
    routes: [
      {
        method: 'GET',
        path: '/api/user-defaults',
        handler: async (_req, res) => {
          send(res, 200, reload());
        },
      },
      {
        method: 'POST',
        path: '/api/user-defaults',
        handler: async (req, res) => {
          try {
            const patch = checkPatch(await readBody(req));
            const local = selectKeys(patch, LOCAL_KEYS);
            const shared = selectKeys(patch, SHARED_KEYS);
            if (Object.keys(local).length) {
              defaults.currentSync();
              if (defaults.error) throw Object.assign(new Error(BROKEN_MESSAGE), { status: 409 });
            }
            if (Object.keys(shared).length) await settings.update((current) => ({
              ...shared,
              ...(shared.accountLabels && { accountLabels: mergeAccountLabels(current.accountLabels, shared.accountLabels) }),
            }));
            if (Object.keys(local).length) await defaults.update(local);
            const next = reload();
            publish(next);
            send(res, 200, next);
          } catch (err) {
            send(res, err.status ?? 500, { error: err.status ? err.message : '저장하지 못했어요.' });
          }
        },
      },
    ],
  };
}
