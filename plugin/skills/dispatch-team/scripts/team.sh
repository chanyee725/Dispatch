#!/usr/bin/env bash
# Create a Dispatch team for a task.
#   team.sh <project-dir> <small|risky|standard|ui|full> "<task>"
# Starts or reuses the server (plugin scripts/start.sh), connects Claude when the CLI is logged in,
# and creates the preset's sessions with the shared team rules prepended to the task.
# Models: each role's default (the project's 설정 → roleModels), else DISPATCH_TEAM_ROLE_MODELS
# (JSON { role: modelId }, e.g. '{"impl":"gemini-4-hydrogen-high"}' for a UI issue), else DISPATCH_TEAM_MODEL for all.
# Mode: DISPATCH_TEAM_MODE (plan | impl | review | docs | quickfix | research) gives every session that mode's
# harness profile (#748, #856) where no model is named; unset, each session keeps its role default.
# One team per issue (#1031): the issue is DISPATCH_TEAM_ISSUE, else the first #<n> in the task. When a live lead
# already holds it (its sessions' issue, its session task line or an open board task names it), no team starts and
# that lead's name is printed instead. DISPATCH_TEAM_IGNORE_LEAD (name or id) is left out of that check (relay.sh
# passes the lead it replaces). Every session records the issue. A live merge role in the project is reused, not doubled,
# unless it is a child of DISPATCH_TEAM_IGNORE_LEAD (relay.sh removes those).
set -euo pipefail

here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
skill="$(dirname "$here")"
plugin_root="$(dirname "$(dirname "$skill")")"
start_sh="$plugin_root/scripts/start.sh"
setup_sh="$(dirname "$skill")/dispatch/scripts/setup.sh"
source "$plugin_root/scripts/skill-json.sh"

project="${1:?usage: team.sh <project-dir> <small|risky|standard|ui|full> \"<task>\"}"
preset="${2:?preset: small | risky | standard | ui | full}"
task="${3:?task text}"
project="$(cd "$project" && pwd)"
port="${DISPATCH_PORT:-4330}"
url="http://127.0.0.1:$port"
H=(-H 'content-type: application/json' -H 'x-dispatch: 1')

case "$preset" in
  small)    items='[{"role":"lead"},{"role":"impl"},{"role":"review"},{"role":"test"}]' ;;
  risky)    items='[{"role":"lead"},{"role":"impl"},{"role":"review","n":2}]' ;;
  standard) items='[{"role":"lead"},{"role":"impl","n":2},{"role":"review"},{"role":"test"}]' ;;
  ui)       items='[{"role":"lead"},{"role":"impl"},{"role":"design"},{"role":"review"}]' ;;
  full)     items='[{"role":"lead"},{"role":"impl","n":2},{"role":"review","n":2},{"role":"test"},{"role":"docs"}]' ;;
  *) echo "Unknown preset '$preset' (small | risky | standard | ui | full)" >&2; exit 2 ;;
esac
# Every preset opens PRs and merges through the two roles (#1031): leads and implementers do neither.
items="${items%]},{\"role\":\"pr\"},{\"role\":\"merge\"}]"

issue="${DISPATCH_TEAM_ISSUE:-$(printf '%s' "$task" | grep -oE '#[0-9]+' | head -n1 | tr -d '#' || true)}"
case "$issue" in ""|*[!0-9]*) issue="" ;; esac

# Checked before anything starts: a bad value inside mk's command substitution would not stop the script.
if [ -n "${DISPATCH_TEAM_ROLE_MODELS:-}" ]; then
  node -e 'const v = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (!v || typeof v !== "object" || Array.isArray(v)) throw 0' <<<"$DISPATCH_TEAM_ROLE_MODELS" 2>/dev/null \
    || { echo 'DISPATCH_TEAM_ROLE_MODELS is not JSON like {"impl":"gemini-4-hydrogen-high"}' >&2; exit 2; }
fi

case "${DISPATCH_TEAM_MODE:-}" in
  ""|plan|impl|review|docs|quickfix|research) ;;
  *) echo "DISPATCH_TEAM_MODE is one of plan | impl | review | docs | quickfix | research" >&2; exit 2 ;;
esac

# Server: reuse when it already serves this project; start.sh prints why it can't otherwise.
DISPATCH_PORT="$port" "$start_sh" "$project"

declare +x state tasks lead_body team_body
state="$(skill_curl 'GET /api/state' -f "$url/api/state")"
claude="$(skill_json 'Check Claude connection' '
  const provider = readJson(0, "GET /api/state").providers?.claude;
  console.log(provider?.connected ? "connected" : provider?.cliLoggedIn ? "logged-in" : "unavailable");
' <<<"$state")"
if [ "$claude" != "connected" ]; then
  if [ "$claude" != "logged-in" ]; then
    echo "Claude CLI is not logged in. Ask the user to run: ! $setup_sh claude" >&2
    exit 1
  fi
  skill_curl 'POST /api/providers/claude/login' -f -X POST "$url/api/providers/claude/login" "${H[@]}" -d '{}' >/dev/null
fi

# Duplicate guard: after a server restart a relay may run again; the issue's live lead keeps it.
tasks="$(skill_curl 'GET /api/tasks' -f "$url/api/tasks")" || tasks='{"tasks":[]}'
holder="$(skill_json 'Check for an existing lead' '
  const [issue, ignore] = process.argv.slice(1);
  const n = Number(issue); if (!n) process.exit(0);
  const sessions = readJson(0, "GET /api/state").sessions || [];
  const tasks = readJson(3, "GET /api/tasks").tasks || [];
  const live = (s) => ["starting", "running", "waiting", "idle"].includes(s.status);
  const re = new RegExp(`#${n}(?![0-9])`);
  const l = sessions.find((s) => s.canSpawn && live(s) && s.id !== ignore && s.name !== ignore && (s.issue === n
    || re.test(s.task || "") || tasks.some((t) => t.lead === s.id && t.stage !== "done" && re.test(t.title || ""))));
  if (l) console.log(l.name);
' "$issue" "${DISPATCH_TEAM_IGNORE_LEAD:-}" <<<"$state" 3<<<"$tasks")"
if [ -n "$holder" ]; then
  echo "$holder"
  echo "Issue #$issue already has a live lead ($holder); no new team started." >&2
  exit 0
fi
# One merge role per project: a live one stays the project's merger, so this team gets none. The ignored lead's
# children do not count: relay.sh removes them once this team is up, so this team makes its own merge role.
merger="$(skill_json 'Find the merge role' '
  const ignore = process.argv[1];
  const sessions = readJson(0, "GET /api/state").sessions || [];
  const old = ignore ? sessions.find((x) => x.id === ignore || x.name === ignore) : null;
  const s = sessions.find((x) => x.role === "merge" && ["starting", "running", "waiting", "idle"].includes(x.status) && !(old && x.parent === old.id));
  if (s) console.log(s.name);
' "${DISPATCH_TEAM_IGNORE_LEAD:-}" <<<"$state")"
if [ -n "$merger" ]; then
  items="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).filter((i) => i.role !== "merge")))' "$items")"
fi

# Lead first, then every teammate created as its child: a child's finished turn is forwarded to the lead,
# so the lead wakes on reports instead of polling, and its list_sessions shows the team.
mk() { # mk <items-json> <role-note> [parent-id] → POST body
  local role_models='{}'
  skill_json 'Build session creation request' '
    const [rulesPath, task, items, note, parent, model, effort, perm, mode, issue] = process.argv.slice(1);
    const rules = fs.readFileSync(rulesPath, "utf8").trim();
    const roleModels = readJson(0, "DISPATCH_TEAM_ROLE_MODELS");
    // DISPATCH_TEAM_MODEL / _EFFORT / _PERM override every item (cheap test runs: claude-haiku-5-5, low;
    // a fully hands-off team: auto).
    const list = JSON.parse(items).map((i) => ({
      ...i, ...(issue && { issue: Number(issue) }), ...(roleModels[i.role] && { model: roleModels[i.role] }), ...(model && { model }), ...(effort && { effort }), ...(perm && { perm }),
    }));
    process.stdout.write(JSON.stringify({
      commonPrompt: `${rules}\n\n${note}\n\nTask from the user:\n${task}`,
      worktree: true,
      items: list,
      ...(parent && { parent }),
      ...(mode && { mode }),
    }));
  ' "$skill/reference/rules.md" "$task" "$1" "$2" "${3:-}" "${DISPATCH_TEAM_MODEL:-}" "${DISPATCH_TEAM_EFFORT:-}" "${DISPATCH_TEAM_PERM:-}" "${DISPATCH_TEAM_MODE:-}" "$issue" <<<"${DISPATCH_TEAM_ROLE_MODELS:-$role_models}"
}

lead_items="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).filter(i => i.role === "lead")))' "$items")"
team_items="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).filter(i => i.role !== "lead")))' "$items")"

# The server refuses a lead's children past settings.team.maxChildren (default 8). Checked before the lead exists,
# so a team that cannot be built leaves no lone lead holding the issue.
over="$(skill_json 'Check the teammate limit' '
  const items = process.argv[1];
  const max = readJson(0, "GET /api/state").settings?.team?.maxChildren ?? 8;
  const n = JSON.parse(items).reduce((a, i) => a + (i.n ?? 1), 0);
  if (n > max) console.log(`${n} teammates but maxChildren is ${max}`);
' "$team_items" <<<"$state")"
if [ -n "$over" ]; then
  echo "Preset '$preset' needs $over (설정 → 관리자와 팀). Pick a smaller preset or raise it; no team started." >&2
  exit 1
fi

lead_body="$(mk "$lead_items" "Your team is being created right now as your children (list_sessions shows them). Do not create sessions for these roles again; assign work to them with send_message. Each teammate's finished turn reaches you automatically as a \"[name 보고 · branch]\" message, so end your turn when you are waiting for a report instead of sleeping or polling.${merger:+ The merge role of this project is $merger (not your child): hand merges to it with send_message.}")"
lead_line="$(printf '%s' "$lead_body" | skill_create_sessions 'Create lead (POST /api/sessions)' "$url" with-id)"
lead_id="${lead_line##*$'\t'}"
if ! team_lines="$(
  {
    team_body="$(mk "$team_items" "Your lead is the 관리자 session. Wait for its assignment before starting work: answer this first message only with a one-line ready note. Final work reports go to the lead. Use message_lead for questions to the lead, and this session's Dispatch web question card for questions to the user." "$lead_id")" || exit "$?"
    printf '%s' "$team_body" | skill_create_sessions 'Create teammates (POST /api/sessions)' "$url" with-id
  } 2>&1
)"; then
  # No lone lead: it would hold the issue, and a rerun would only print its name (#1034).
  if curl -sf -X POST "$url/api/sessions/$lead_id/remove" "${H[@]}" -d '{}' >/dev/null; then
    printf '%s The team was not created, so its lead was removed.\n' "$team_lines" >&2
  else
    printf '%s Could not remove the lead %s (curl exit %s).\n' "$team_lines" "${lead_line%%$'\t'*}" "$?" >&2
  fi
  exit 1
fi
printf '%s\n%s\n' "$lead_line" "$team_lines" | cut -f1-3
echo "Dispatch: $url"
