import os from "node:os";
import { runCli, spawnCli } from "./cli.js";
import { onJsonLines } from "./hub-util.js";
import { CLAUDE_USAGE_TIMEOUT_MS, GEMINI_USAGE_MS, geminiUsageResult } from "./limits.js";

const empty = status => ({ status, windows: [] });
const finite = value => typeof value === "number" && Number.isFinite(value);
const timestamp = value => finite(value) && value > 0 && value <= 8.64e15 ? value : null;

function period(minutes) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return null;
  if (minutes === 10080) return "주간";
  if (minutes % 1440 === 0) return `${minutes / 1440}일`;
  if (minutes % 60 === 0) return `${minutes / 60}시간`;
  return `${minutes}분`;
}

function codexWindows(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (limits == null || (limits.limitId != null && limits.limitId !== "codex")) return empty("unavailable");
  const windows = [limits.primary, limits.secondary].flatMap(window => {
    if (!finite(window?.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) return [];
    return [{ label: period(window.windowDurationMins), used: window.usedPercent / 100, reset: finite(window.resetsAt) ? timestamp(window.resetsAt * 1000) : null }];
  });
  const status = windows.length === 0 ? "unavailable"
    : windows.length < 2 || windows.some(window => window.label == null || window.reset == null) ? "partial" : "available";
  return { status, windows };
}

/** Reads the signed-in account's quota via read-only RPC. No thread, model turn or rollout is needed. */
export async function codexAccountUsage(spawn = spawnCli) {
  let proc;
  try {
    proc = spawn("codex", ["app-server", "--listen", "stdio://", "-c", 'sandbox_mode="read-only"'], {
      cwd: os.tmpdir(), stdio: ["pipe", "pipe", "ignore"],
    });
    return await new Promise(resolve => {
      let expected = 1;
      const finish = value => { clearTimeout(timer); resolve(value); };
      const fail = () => finish(empty("error"));
      const timer = setTimeout(fail, 15_000);
      const send = message => proc.stdin.write(JSON.stringify(message) + "\n");
      proc.once("error", fail);
      proc.once("close", fail);
      proc.stdin.on("error", fail);
      onJsonLines(proc.stdout, msg => {
        if (msg?.id !== expected || msg.method) return;
        expected++;
        if (msg.error) {
          return finish(empty(msg.id === 2 && msg.error.code === -32601 ? "unavailable" : "error"));
        }
        if (msg.id === 2) return finish(codexWindows(msg.result));
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "dispatch", version: "1.0.0" } } });
    });
  } catch {
    return empty("error");
  } finally {
    proc?.kill();
  }
}

/** Share one read across the status endpoints without extending the observation timestamp on cache hits. */
export function cachedCodexUsage(read = codexAccountUsage, now = Date.now) {
  let cached;
  let pending;
  return async () => {
    if (cached && now() - cached.updatedAt < (cached.status === "error" ? 5_000 : 60_000)) return cached;
    pending ??= Promise.resolve().then(read).catch(() => empty("error")).then(result => {
      cached = { ...result, updatedAt: now() };
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  };
}

function claudeAccountUsage(limits) {
  const windows = [
    { label: "5시간", used: limits.five, reset: timestamp(limits.fiveReset), observedAt: timestamp(limits.fiveObservedAt) },
    { label: "주간", used: limits.seven, reset: timestamp(limits.sevenReset), observedAt: timestamp(limits.sevenObservedAt) },
    { label: "Fable 주간", used: limits.fable, reset: timestamp(limits.fableReset), observedAt: timestamp(limits.fableObservedAt) },
  ].filter(window => finite(window.used) && window.used >= 0 && window.used <= 1);
  const status = windows.length === 0 ? "empty"
    : windows.filter(window => window.label !== "Fable 주간").length < 2 || windows.some(window => window.reset == null)
      ? "partial" : "available";
  return { status, windows };
}

const CLAUDE_TOKEN_FIELDS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"];

/** Older CLI versions may send an unsupported slash command to a model. */
export function supportsClaudeUsage(provider) {
  if (!provider?.connected || provider.method !== "구독 계정 (claude.ai)") return false;
  const version = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(provider.cli ?? "");
  if (!version) return false;
  const [major, minor, patch] = version.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 335)));
}

/** The CLI handles its own authentication; only verified numeric usage meters leave this function. */
export async function readClaudeUsage(run = runCli) {
  const env = { ...process.env, CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" };
  delete env.CLAUDECODE;
  const { stdout } = await run("claude", [
    "-p", "--verbose", "--output-format", "stream-json", "--no-session-persistence",
    "--model", "haiku", "--effort", "low", "--max-turns", "1", "--strict-mcp-config",
    "--setting-sources", "", "--system-prompt", "Respond with OK only.", "--tools", "", "--", "/usage",
  ], { cwd: os.tmpdir(), env, timeout: CLAUDE_USAGE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  let rows;
  let zeroUsage = false;
  for (const line of stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === "assistant" && event.usage_report) rows = event.usage_report.rate_limits?.limits;
    if (event?.type === "result") {
      zeroUsage = event.subtype === "success" && event.is_error === false && event.total_cost_usd === 0
        && CLAUDE_TOKEN_FIELDS.every(field => event.usage?.[field] === 0);
    }
  }
  const windows = {};
  if (!zeroUsage || !Array.isArray(rows)) return windows;
  for (const row of rows) {
    if (!finite(row?.percent) || row.percent < 0 || row.percent > 100 || row.scope?.surface != null) continue;
    const model = row.scope?.model?.display_name;
    const slot = row.kind === "session" && row.scope?.model == null ? "five"
      : row.kind === "weekly_all" && row.scope?.model == null ? "seven"
      : row.kind === "weekly_scoped" && typeof model === "string" && /\bfable\b/i.test(model) ? "fable" : null;
    if (!slot || Object.hasOwn(windows, slot)) continue;
    const reset = typeof row.resets_at === "string" ? timestamp(Date.parse(row.resets_at)) : null;
    windows[slot] = { utilization: row.percent / 100, resetsAt: reset == null ? null : reset / 1000 };
  }
  return windows;
}

export async function accountUsage(id, { providers, hub }, { codex = codexAccountUsage, gemini = () => geminiUsageResult(runCli), now = Date.now } = {}) {
  const disconnected = { connection: "disconnected", status: null, windows: [] };
  const provider = providers()[id];
  if (!provider?.connected) return disconnected;
  if (id === "claude") {
    return { connection: "connected", ...claudeAccountUsage(hub.limits), updatedAt: timestamp(hub.limits.updatedAt) };
  }
  if (id === "openai") {
    const usage = provider.method === "API 키" ? empty("unavailable") : await codex();
    if (!providers()[id]?.connected || providers()[id]?.method !== provider.method) return disconnected;
    return { connection: "connected", ...usage, updatedAt: usage.windows.length ? timestamp(usage.updatedAt ?? now()) : null };
  }
  const { status, windows, updatedAt } = await gemini();
  if (!providers()[id]?.connected) return disconnected;
  const quota = hub.shared?.gemini;
  const reset = timestamp(quota?.reset);
  const observedAt = timestamp(quota?.at);
  const checkedAt = now();
  // Without a reset, a quota signal is current only within the usage polling interval.
  const knownQuota = typeof quota?.reached === "boolean" && (reset != null
    ? reset > checkedAt
    : observedAt != null && checkedAt - observedAt < GEMINI_USAGE_MS);
  // agy --version confirms installation only. A quota response can verify the account connection.
  return {
    connection: windows.length ? "connected" : "unverified", status, windows,
    updatedAt: windows.length ? timestamp(updatedAt) : null,
    ...(knownQuota && { reached: quota.reached, reset }),
  };
}
