#!/usr/bin/env bash
# Switch every open session of the Dispatch server on $DISPATCH_PORT (default 4330) to a permission mode.
#   auto-all.sh [mode]      mode: auto (default) | acceptEdits | plan | manual
# Uses POST /api/sessions/<id>/perm, so sessions keep their transcript and context.
set -euo pipefail

here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
source "$here/../../../scripts/skill-json.sh"

mode="${1:-auto}"
url="http://127.0.0.1:${DISPATCH_PORT:-4330}"
declare +x state out
state="$(skill_curl 'GET /api/state' -f "$url/api/state")" || exit 1

skill_json 'Find sessions for permission change' '
  const s = readJson(0, "GET /api/state");
  for (const x of s.sessions) if (x.status !== "done" && x.perm !== process.argv[1]) console.log(`${x.id}\t${x.name}\t${x.perm}`);
' "$mode" <<<"$state" | while IFS=$'\t' read -r id name perm; do
  step='Change permissions (POST /api/sessions/:id/perm)'
  if ! out="$(printf '{"perm":"%s"}' "$mode" | skill_curl "$step" \
      -X POST "$url/api/sessions/$id/perm" -H 'content-type: application/json' -H 'x-dispatch: 1' --data-binary @- -w '\n%{http_code}')"; then
    continue
  fi
  if skill_json "$step" '
    const status = process.argv[1];
    const fallback = "server did not confirm the change";
    const r = readResponse(status, "POST /api/sessions/:id/perm", fallback);
    if (r?.ok !== true) fail(`${fallback} (HTTP ${status})`);
  ' "${out##*$'\n'}" <<<"${out%$'\n'*}"; then
    echo "$name: $perm → $mode"
  fi
done
