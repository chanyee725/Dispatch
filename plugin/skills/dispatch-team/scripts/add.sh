#!/usr/bin/env bash
# Add one teammate to an existing lead, with the shared team rules and the lead as its parent.
#   add.sh <lead-name-or-id> <role> "<task>" [model]
# e.g. add.sh "Juno" design "Review every merged screen against the design guide." claude-opus-5-5
set -euo pipefail

here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
skill="$(dirname "$here")"
source "$here/../../../scripts/skill-json.sh"
lead="${1:?usage: add.sh <lead-name-or-id> <role> \"<task>\" [model]}"
role="${2:?role id (impl, review, test, design, docs)}"
task="${3:?task text}"
model="${4:-${DISPATCH_TEAM_MODEL:-}}"
url="http://127.0.0.1:${DISPATCH_PORT:-4330}"

declare +x state body
state="$(skill_curl 'GET /api/state' -f "$url/api/state")" || exit 1
body="$(skill_json 'Build teammate creation request' '
  const [lead, role, task, model, effort, perm, rulesPath] = process.argv.slice(1);
  const st = readJson(0, "GET /api/state");
  const l = st.sessions.find(s => s.canSpawn && (s.id === lead || s.name === lead));
  if (!l) { console.error(`No lead named "${lead}". Leads: ${st.sessions.filter(s => s.canSpawn).map(s => s.name).join(", ") || "none"}`); process.exit(1); }
  const rules = fs.readFileSync(rulesPath, "utf8").trim();
  process.stdout.write(JSON.stringify({
    worktree: true, parent: l.id,
    items: [{ role, task: `${rules}\n\nYour lead is ${l.name}. Your final answer each turn is forwarded to it automatically.\n\n${task}`,
      ...(model && { model }), ...(effort && { effort }), ...(perm && { perm }) }],
  }));
' "$lead" "$role" "$task" "$model" "${DISPATCH_TEAM_EFFORT:-}" "${DISPATCH_TEAM_PERM:-}" "$skill/reference/rules.md" <<<"$state")"
printf '%s' "$body" | skill_create_sessions 'Create teammate (POST /api/sessions)' "$url"
