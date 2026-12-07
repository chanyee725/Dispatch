// Models, as standalone Dispatch offers them (issue #587): Claude and Gemini are a fixed list, Codex
// publishes its catalog through `codex debug models`. Reading the static list starts no process;
// codexModels() starts the codex CLI (through cli.js), so it runs only once OpenAI Codex is connected.
import { runCli } from "./cli.js";

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const GEMINI_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const GEMINI_MODELS = [
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
].map(m => ({ ...m, provider: "gemini", efforts: GEMINI_EFFORTS, defaultEffort: "high", contextWindow: 1000000 }));

const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-fable-5-1", label: "Fable 5.1" },
  { id: "claude-fable-5-2", label: "Fable 5.2" },
].map(m => ({ ...m, provider: "claude", efforts: CLAUDE_EFFORTS, defaultEffort: null, contextWindow: 200000 }));

const GEMINI_DEFAULTS = { provider: "gemini", efforts: GEMINI_EFFORTS, defaultEffort: "high", contextWindow: 1000000 };
const GEMINI_ID = /^[a-z][a-z0-9._-]*[a-z0-9]$/;

/** The built-in Gemini list: what is offered until `agy models` answers, and when it cannot. */
export const builtinGeminiModels = () => GEMINI_MODELS.map(m => ({ ...m }));

/**
 * Parses `agy models` output: JSON (an array of ids or { id | name | model, label | display_name }, or { models: [...] })
 * or plain lines ("id", "- id  Label", "id (Label)", table rows split by | or tabs). Header and prose lines are
 * skipped: an id is lowercase, hyphenated and one word. Ids are unique; [] when nothing parses.
 */
export function parseAgyModels(text) {
  const rows = [];
  const add = (id, label) => {
    id = String(id ?? "").trim();
    if (!id.includes("-") || id.length > 80 || !GEMINI_ID.test(id) || rows.some(r => r.id === id)) return;
    rows.push({ id, label: String(label ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || id });
  };
  const src = String(text ?? "").trim();
  let json;
  try { json = JSON.parse(src); } catch { /* plain text */ }
  if (json !== undefined) {
    const list = Array.isArray(json) ? json : Array.isArray(json?.models) ? json.models : [];
    for (const m of list) {
      if (typeof m === "string") add(m);
      else if (m && typeof m === "object") add(m.id ?? m.name ?? m.model, m.label ?? m.display_name ?? m.displayName);
    }
  } else {
    for (const raw of src.split("\n")) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/^[\s*•>-]+/, "").trim();
      if (!line) continue;
      const cells = line.split(/\s*[|\t]\s*/).filter(Boolean);
      const [first, ...rest] = cells[0].split(/\s+/);
      const tail = cells.length > 1 ? cells.slice(1).join(" ") : rest.join(" ");
      add(first, tail.replace(/\s*\((current|default)\)$/i, "").replace(/^\((.*)\)$/, "$1"));
    }
  }
  return rows;
}

/** Gemini models from `agy models` (through cli.js, no shell). [] when agy is missing, logged out or fails: callers keep the built-in list. */
export async function agyModels(run = runCli) {
  try {
    const { stdout } = await run("agy", ["models"], { maxBuffer: 4 << 20, timeout: 20000 });
    return parseAgyModels(stdout).map(m => ({ ...m, ...GEMINI_DEFAULTS }));
  } catch {
    return [];
  }
}

/** The models known without starting a CLI: Gemini and Claude. */
export function staticModels() {
  return [...GEMINI_MODELS, ...CLAUDE_MODELS].map(m => ({ ...m }));
}

/** Codex's own catalog; only "list" models are user-selectable. [] when codex is missing or fails. */
export async function codexModels(run = runCli) {
  try {
    const { stdout } = await run("codex", ["debug", "models"], { maxBuffer: 64 << 20, timeout: 20000 });
    const data = JSON.parse(stdout);
    const list = Array.isArray(data) ? data : data.models || [];
    return list
      .filter(m => m && m.visibility === "list" && typeof m.slug === "string")
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      .map(m => ({
        id: m.slug,
        label: m.display_name || m.slug,
        provider: "openai",
        efforts: (m.supported_reasoning_levels || []).map(l => l.effort).filter(e => typeof e === "string"),
        defaultEffort: m.default_reasoning_level || null,
        contextWindow: m.context_window || 272000,
      }));
  } catch {
    return [];
  }
}
