import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { userDir } from "./paths.js";

// Usage limits per provider (ported from standalone Dispatch, issue #587). Claude reports its windows
// in the stream; Codex's are read from what the codex CLI already records locally (only the limit
// numbers are parsed, nothing else from those files is kept or sent anywhere); Gemini's come from
// agy's /usage command (numbers only), and its "quota reached" error sets a flag with its reset time.

export const CODEX_SESSIONS = path.join(os.homedir(), ".codex", "sessions");

async function newestRollout(dir, depth = 0) {
  let best = null;
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) {
      const f = await newestRollout(p, depth + 1);
      if (f && (!best || f.mtime > best.mtime)) best = f;
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      const m = (await stat(p).catch(() => null))?.mtimeMs ?? 0;
      if (!best || m > best.mtime) best = { path: p, mtime: m };
    }
  }
  return best;
}

async function tail(file, bytes = 256 * 1024) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally { await fh.close(); }
}

const windowLabel = min => (min >= 40000 ? "월간" : min >= 10000 ? "주간" : min >= 1440 ? `${Math.round(min / 1440)}일` : `${Math.round(min / 60)}시간`);

const codexCache = new Map(); // dir -> { at, value }
/** Latest Codex rate limits (primary/secondary windows) from its newest session log; cached for a minute. */
export async function codexLimits(dir = CODEX_SESSIONS, now = Date.now()) {
  const hit = codexCache.get(dir);
  if (hit && now - hit.at < 60_000) return hit.value;
  let value = null;
  try {
    const f = await newestRollout(dir);
    if (f) {
      const text = await tail(f.path);
      const i = text.lastIndexOf('"rate_limits":');
      if (i >= 0) {
        // Parse the object that follows: count braces from the first "{".
        const start = text.indexOf("{", i);
        let depth = 0, end = start;
        for (; end < text.length; end++) { if (text[end] === "{") depth++; else if (text[end] === "}" && --depth === 0) break; }
        const rl = JSON.parse(text.slice(start, end + 1));
        const num01 = v => (typeof v === "number" && Number.isFinite(v) ? v / 100 : 0);
        // slot: which Codex guard threshold applies (primary = the short window, secondary = the weekly one).
        const win = (w, slot) => (w ? { slot, label: windowLabel(w.window_minutes ?? 0), used: num01(w.used_percent), reset: typeof w.resets_at === "number" ? w.resets_at * 1000 : null } : null);
        value = { windows: [win(rl.primary, "five"), win(rl.secondary, "seven")].filter(Boolean), plan: typeof rl.plan_type === "string" ? rl.plan_type : null, updatedAt: f.mtime };
      }
    }
  } catch { value = null; }
  codexCache.set(dir, { at: now, value });
  return value;
}

/* ---------------- Gemini usage windows (#878) ---------------- */
// `agy -p /usage --output-format json` answers the /usage slash command without a model turn (0 tokens):
// { command: { name: "usage", data: { groups: [{ name, buckets: [{ id, window, remaining_fraction, reset_time }] }] } } }.
// Only the "Gemini Models" group is kept (Dispatch runs Gemini models through agy); only the numbers are read.

const GEMINI_WINDOW_LABELS = { weekly: "주간", daily: "일간", "5h": "5시간", five_hour: "5시간", monthly: "월간" };

function readGeminiUsage(out) {
  let data;
  try { data = typeof out === "string" ? JSON.parse(out) : out; } catch { return { status: "error", windows: [] }; }
  if (data?.status && data.status !== "SUCCESS") return { status: "error", windows: [] };
  const groups = data?.command?.name === "usage" ? data.command.data?.groups : null;
  if (!Array.isArray(groups)) return { status: "unavailable", windows: [] };
  const windows = [];
  let incomplete = false;
  for (const g of groups) {
    if (!/gemini/i.test(String(g?.name ?? ""))) continue;
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      const left = b?.remaining_fraction;
      if (typeof left !== "number" || !Number.isFinite(left) || left < 0 || left > 1) {
        incomplete = true;
        continue;
      }
      const reset = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      const label = Object.hasOwn(GEMINI_WINDOW_LABELS, b.window) ? GEMINI_WINDOW_LABELS[b.window] : "기간 미확인";
      incomplete ||= !Number.isFinite(reset) || label === "기간 미확인";
      windows.push({ label, used: 1 - left, reset: Number.isFinite(reset) ? reset : null });
    }
  }
  return { status: windows.length ? (incomplete ? "partial" : "available") : "unavailable", windows };
}

export const geminiUsageWindows = out => readGeminiUsage(out).windows;

export const GEMINI_USAGE_MS = 5 * 60_000;
let geminiCache = null;
let geminiPending = null;
/** Forgets the cached /usage answer (tests). */
export const resetGeminiUsageCache = () => { geminiCache = null; geminiPending = null; };

/**
 * Gemini's usage windows via `run` (runCli from cli.js: agy -p /usage), shared by the polling endpoints.
 */
export async function geminiUsageResult(run, now = Date.now()) {
  if (geminiCache && now - geminiCache.at < (geminiCache.value.status === "error" ? 10_000 : GEMINI_USAGE_MS)) return geminiCache.value;
  geminiPending ??= (async () => {
    let result;
    try {
      const { stdout } = await run("agy", ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s", "--mode", "plan"], { cwd: os.tmpdir(), timeout: 30_000, maxBuffer: 1024 * 1024 });
      result = readGeminiUsage(stdout);
    } catch { result = { status: "error", windows: [] }; }
    const value = { ...result, updatedAt: now };
    geminiCache = { at: now, value };
    geminiPending = null;
    return value;
  })();
  return geminiPending;
}

/** "Resets in 3h20m" / "Resets in 45m" from a Gemini quota error, as an epoch ms. */
export function geminiResetFrom(text, now = Date.now()) {
  const m = /resets? in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i.exec(text || "");
  if (!m || (!m[1] && !m[2])) return null;
  return now + ((+m[1] || 0) * 60 + (+m[2] || 0)) * 60_000;
}
export const isQuotaError = text => /RESOURCE_EXHAUSTED|quota reached|code 429/i.test(text || "");

/* ---------------- Shared Claude / Gemini limits ---------------- */
// Claude windows and the Gemini quota are account-wide, so every Dispatch server on this machine
// reads and writes one file, ~/.dispatch/limits.json (paths.js), next to drawing.json. Only numbers
// and reset times go in it — no account, email or token. Keys this server does not know are kept
// untouched on write.

export const LIMITS_FILE = path.join(userDir({}), "limits.json");
// fable: the weekly window the CLI reports as seven_day_overage_included (models with their own weekly
// bucket, Fable today). Only Fable turns carry it, so it keeps its last value between them.
const CLAUDE_WINDOWS = ["five", "seven", "fable"];
const EMPTY_CLAUDE = () => ({
  five: null, seven: null, fable: null,
  fiveReset: null, sevenReset: null, fableReset: null,
  fiveObservedAt: null, sevenObservedAt: null, fableObservedAt: null,
  updatedAt: null,
});
const num = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const CLAUDE_USAGE_MS = 5 * 60_000;
export const CLAUDE_USAGE_TIMEOUT_MS = 20_000;
const CLAUDE_RETRY_MS = 10_000;

/** Keeps the known number fields only; anything else in the input is dropped. */
export function cleanClaude(l) {
  const c = EMPTY_CLAUDE();
  if (!l || typeof l !== "object") return c;
  for (const k of Object.keys(c)) c[k] = num(l[k]);
  for (const slot of CLAUDE_WINDOWS) {
    const key = `${slot}ObservedAt`;
    if (c[slot] != null && !Object.hasOwn(l, key)) c[key] = c.updatedAt;
  }
  return c;
}
const newer = (a, b) => (a ?? -Infinity) > (b ?? -Infinity);

/** Gemini: reached or not, when it resets, and when that was seen (`at`); null when never seen. */
export function cleanGemini(g) {
  if (!g || typeof g !== "object" || num(g.at) == null) return null;
  return { reached: g.reached === true, reset: num(g.reset), at: g.at };
}

/** Keys this server does not know: kept as they are. */
function cleanClaudePoll(poll) {
  return num(poll?.at) != null && num(poll?.nextAt) != null ? { at: poll.at, nextAt: poll.nextAt } : null;
}

const KNOWN = ["claude", "gemini", "claudePoll"];
const extras = x => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([k]) => !KNOWN.includes(k))) : {});

/** Per section, the side with the newer timestamp wins; unknown keys are kept (b over a). */
export function mergeLimits(a, b) {
  const ca = cleanClaude(a?.claude), cb = cleanClaude(b?.claude);
  const ga = cleanGemini(a?.gemini), gb = cleanGemini(b?.gemini);
  const pa = cleanClaudePoll(a?.claudePoll), pb = cleanClaudePoll(b?.claudePoll);
  return {
    ...extras(a), ...extras(b), claude: newer(cb.updatedAt, ca.updatedAt) ? cb : ca,
    gemini: newer(gb?.at, ga?.at) ? gb : ga, claudePoll: newer(pb?.at, pa?.at) ? pb : pa,
  };
}

/**
 * The shared limits file. Writes merge with what is on disk (newest wins) and replace it with a
 * temp file + rename, so concurrent servers never see a half-written file. refresh() (polled by the
 * server) picks up another server's change and emits "change".
 */
export class SharedLimits extends EventEmitter {
  static WAIT_MS = 2000;
  static STALE_MS = 10_000;
  constructor(file = LIMITS_FILE) {
    super();
    this.file = file;
    this.data = { claude: EMPTY_CLAUDE(), gemini: null, claudePoll: null };
  }

  get claude() { return this.data.claude; }
  get gemini() { return this.data.gemini; }

  async read() {
    try {
      return { data: mergeLimits(JSON.parse(await readFile(this.file, "utf8")), null) };
    } catch (e) {
      return { data: null, missing: e.code === "ENOENT" };
    }
  }

  /**
   * Loads the file. `seed` is an older per-project copy: it is merged in once (newest wins), so the
   * first servers to start after the move fill the shared file with the newest value any had.
   */
  async load(seed = null) {
    const { data } = await this.read();
    this.data = mergeLimits(this.data, data);
    const merged = mergeLimits(this.data, seed);
    if (JSON.stringify(merged) !== JSON.stringify(this.data)) await this.write(seed);
    return this.data;
  }

  /** Re-reads the file if it changed on disk; emits "change" when another server wrote newer values. */
  async refresh() {
    const { data } = await this.read();
    if (!data) return false; // missing or damaged: keep what we have
    const next = mergeLimits(this.data, data);
    const changed = JSON.stringify(next) !== JSON.stringify(this.data);
    const usageChanged = next.claude.updatedAt !== this.data.claude.updatedAt || next.gemini?.at !== this.data.gemini?.at;
    this.data = next;
    if (usageChanged) this.emit("change", this.data);
    // Ours is newer than the disk (a write that lost a race): put it back so other servers see it.
    if (JSON.stringify(next) !== JSON.stringify(data)) await this.write({});
    return changed;
  }

  /**
   * Holds ~/.dispatch/limits.json.lock (O_EXCL create) around read → merge → rename, so two servers
   * writing at once cannot replace a newer value with an older one. A lock older than STALE_MS is
   * left over from a crashed server and is taken over; if the lock cannot be had within WAIT_MS the
   * write goes ahead anyway and refresh() repairs the file on its next tick.
   */
  async lock(strict = false) {
    const lock = this.file + ".lock";
    const until = Date.now() + SharedLimits.WAIT_MS;
    await mkdir(path.dirname(this.file), { recursive: true });
    for (;;) {
      try {
        await (await open(lock, "wx")).close();
        return () => rm(lock, { force: true });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        const st = await stat(lock).catch(() => null);
        if (st && Date.now() - st.mtimeMs > SharedLimits.STALE_MS) { await rm(lock, { force: true }); continue; }
        if (Date.now() > until) return strict ? null : async () => {};
        await new Promise(r => setTimeout(r, 5 + Math.random() * 10));
      }
    }
  }

  /** Records new values (each section only if newer) and writes the merged result. */
  async write(patch, { strict = false, notify = false } = {}) {
    if (typeof patch !== "function") this.data = mergeLimits(this.data, patch);
    const unlock = await this.lock(strict);
    if (!unlock) return this.data;
    const previous = this.data;
    try {
      const { data } = await this.read();
      this.data = mergeLimits(this.data, data);
      if (typeof patch === "function") {
        const next = patch(this.data);
        if (!next) return this.data;
        this.data = mergeLimits(this.data, next);
      }
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(this.data, null, 2));
        await rename(tmp, this.file);
      } catch (e) {
        await rm(tmp, { force: true });
        throw e;
      }
    } finally {
      await unlock();
      if (notify && (this.data.claude.updatedAt !== previous.claude.updatedAt
        || this.data.gemini?.at !== previous.gemini?.at)) this.emit("change", this.data);
    }
    return this.data;
  }

  // A stamp strictly after the one we hold: two updates within the same millisecond must not tie,
  // or mergeLimits (newer wins) would drop the second one.
  stamp(prev) { return Math.max(Date.now(), (prev ?? 0) + 1); }
  setClaude(l) { return this.write({ claude: { ...l, updatedAt: l.updatedAt ?? this.stamp(this.data.claude?.updatedAt) } }); }
  observeClaude(windows) {
    // Apply partial events to the latest shared snapshot under the file lock.
    return this.write(({ claude }) => {
      const updatedAt = this.stamp(claude.updatedAt);
      const next = { ...claude, updatedAt };
      for (const slot of CLAUDE_WINDOWS) {
        const window = windows[slot];
        const used = num(window?.utilization);
        if (used != null) {
          next[slot] = used;
          next[`${slot}ObservedAt`] = updatedAt;
        }
        if (window?.resetsAt) next[`${slot}Reset`] = window.resetsAt * 1000;
      }
      return { claude: next };
    });
  }
  /**
   * Reserve the read on disk before starting the CLI. The reservation expires if the owning server
   * exits. Session writes can continue while the CLI runs.
   */
  async pollClaude(read, now = Date.now) {
    if (this.data.claudePoll?.nextAt > now()) return;
    let reservation;
    let previous;
    let startedAt;
    const options = { strict: true, notify: true };
    await this.write(({ claude, claudePoll }) => {
      startedAt = now();
      if (claudePoll?.nextAt > startedAt) return null;
      if (["five", "seven"].every(slot => claude[`${slot}ObservedAt`] != null
        && startedAt - claude[`${slot}ObservedAt`] < CLAUDE_USAGE_MS
        && (claude[`${slot}Reset`] == null || claude[`${slot}Reset`] > startedAt))) return null;
      reservation = Math.max(startedAt, (claudePoll?.at ?? 0) + 1);
      previous = claude;
      return { claudePoll: { at: reservation, nextAt: startedAt + CLAUDE_USAGE_TIMEOUT_MS + CLAUDE_RETRY_MS } };
    }, options);
    if (reservation == null) return;

    const windows = await Promise.resolve().then(read).catch(() => ({}));
    await this.write(({ claude, claudePoll }) => {
      if (claudePoll?.at !== reservation) return null;
      const next = { ...claude };
      let changed = false;
      let readAny = false;
      for (const slot of CLAUDE_WINDOWS) {
        const window = windows[slot];
        const used = num(window?.utilization);
        if (used == null || used < 0 || used > 1) continue;
        readAny = true;
        const observed = `${slot}ObservedAt`;
        if ((claude[observed] ?? -Infinity) >= startedAt) continue;
        next[slot] = used;
        next[observed] = startedAt;
        const reset = `${slot}Reset`;
        // A missing reset can inherit the known boundary only if it belongs to this observation's window.
        if (claude[reset] === previous[reset]
          && (window.resetsAt != null || (claude[reset] != null && claude[reset] <= startedAt))) {
          next[reset] = window.resetsAt == null ? null : window.resetsAt * 1000;
        }
        changed = true;
      }
      const finishedAt = now();
      return {
        claudePoll: { at: Math.max(finishedAt, reservation + 1), nextAt: finishedAt + (readAny ? CLAUDE_USAGE_MS : CLAUDE_RETRY_MS) },
        ...(changed && { claude: { ...next, updatedAt: this.stamp(claude.updatedAt) } }),
      };
    }, options);
  }
  setGemini(g) { return this.write({ gemini: { ...g, at: g.at ?? this.stamp(this.data.gemini?.at) } }); }
}
