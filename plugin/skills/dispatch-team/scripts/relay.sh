#!/usr/bin/env bash
# Hand a lead's queue to a fresh team, then remove the old team (one team per issue keeps contexts short).
#   relay.sh <project-dir> <old-lead-name-or-id> <preset> "<task for the new team>"
# Run by the lead as its last step after its issue's PR merged, or by the main session.
# Order: the new team is started first (team.sh); only when that worked are the old lead's teammates and
# then the old lead removed (POST /api/sessions/<id>/remove; a worktree with uncommitted work is kept).
# An empty task means the queue is done: the old team is removed and no new team starts.
# One team per issue (#1031): when a live lead other than the old one already holds the task's issue
# (DISPATCH_TEAM_ISSUE, else the first #<n> in the task), no team starts and that lead's name is printed; the old
# team is still removed if it is there. So a relay run again after a server restart starts no second team.
# Port: DISPATCH_PORT, else <project>/.dispatch/server.port. DISPATCH_TEAM_SH overrides team.sh (tests).
set -euo pipefail

here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
source "$here/../../../scripts/skill-json.sh"
project="${1:?usage: relay.sh <project-dir> <old-lead-name-or-id> <preset> \"<task>\"}"
lead="${2:?old lead name or id}"
preset="${3:?preset: small | risky | standard | ui | full}"
task="${4-}"
port="${DISPATCH_PORT:-$({ tr -dc '0-9' < "$project/.dispatch/server.port"; } 2>/dev/null || true)}"
[ -n "$port" ] || { echo "No Dispatch server port for $project (set DISPATCH_PORT)" >&2; exit 1; }
url="http://127.0.0.1:$port"
team_sh="${DISPATCH_TEAM_SH:-$here/team.sh}"

declare +x state tasks
state="$(skill_curl 'GET /api/state' -f "$url/api/state")" || exit 1
issue=""
if [ -n "$task" ]; then
  issue="${DISPATCH_TEAM_ISSUE:-$(printf '%s' "$task" | grep -oE '#[0-9]+' | head -n1 | tr -d '#' || true)}"
  case "$issue" in ""|*[!0-9]*) issue="" ;; esac
fi
holder=""
if [ -n "$issue" ]; then
  tasks="$(skill_curl 'GET /api/tasks' -f "$url/api/tasks")" || tasks='{"tasks":[]}'
  holder="$(skill_json 'Check for an existing lead' '
    const [issue, old] = process.argv.slice(1);
    const n = Number(issue);
    const sessions = readJson(0, "GET /api/state").sessions || [];
    const tasks = readJson(3, "GET /api/tasks").tasks || [];
    const live = (s) => ["starting", "running", "waiting", "idle"].includes(s.status);
    const re = new RegExp(`#${n}(?![0-9])`);
    const l = sessions.find((s) => s.canSpawn && live(s) && s.id !== old && s.name !== old && (s.issue === n
      || re.test(s.task || "") || tasks.some((t) => t.lead === s.id && t.stage !== "done" && re.test(t.title || ""))));
    if (l) console.log(l.name);
  ' "$issue" "$lead" <<<"$state" 3<<<"$tasks")"
fi
if [ -n "$holder" ]; then
  echo "$holder"
  # Another team holds the first issue: the rest of the queue is not dropped silently.
  printf 'Issue #%s already has a live lead (%s); no new team started. Queue not handed over; start it again without #%s.\n' "$issue" "$holder" "$issue" >&2
  old_exists="$(skill_json 'Find the previous lead' '
    const lead = process.argv[1];
    const s = readJson(0, "GET /api/state");
    console.log(s.sessions.some((s) => s.canSpawn && (s.id === lead || s.name === lead)));
  ' "$lead" <<<"$state")"
  [ "$old_exists" = true ] || exit 0
  task=""
fi
# Old team: the lead's children first, the lead last, so its own Bash call (this script) is cut only at the end.
ids="$(skill_json 'Find the previous team' '
  const lead = process.argv[1];
  const st = readJson(0, "GET /api/state");
  const l = st.sessions.find((s) => s.canSpawn && (s.id === lead || s.name === lead));
  if (!l) { console.error(`No lead named "${lead}". Leads: ${st.sessions.filter((s) => s.canSpawn).map((s) => s.name).join(", ") || "none"}`); process.exit(1); }
  // The old merge role may serve another team too (team.sh reuses a live one): while another live lead is
  // around it stays, and only a project with no other lead loses it with this team (#1034).
  const live = (s) => ["starting", "running", "waiting", "idle"].includes(s.status);
  const others = st.sessions.some((s) => s.canSpawn && s.id !== l.id && live(s));
  for (const s of st.sessions) if (s.parent === l.id && !(s.role === "merge" && others)) console.log(s.id);
  console.log(l.id);
' "$lead" <<<"$state")"

if [ -n "$task" ]; then
  l_id="${ids##*$'\n'}"
  DISPATCH_PORT="$port" DISPATCH_TEAM_IGNORE_LEAD="$l_id" "$team_sh" "$project" "$preset" "$task" || { echo "New team did not start; the old team is kept." >&2; exit 1; }
fi

rc=0
while read -r id; do
  [ -n "$id" ] || continue
  skill_curl "Remove session $id (POST /api/sessions/:id/remove)" -f -X POST "$url/api/sessions/$id/remove" -H 'content-type: application/json' -H 'x-dispatch: 1' -d '{}' >/dev/null \
    || rc=1
done <<<"$ids"
exit $rc
