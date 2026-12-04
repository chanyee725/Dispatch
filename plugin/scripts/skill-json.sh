# Shared I/O for the skill scripts. JSON stays on stdin (fd 3 for a second input).
skill_curl() {
  local step="$1" rc
  shift
  curl -s "$@" || {
    rc=$?
    printf '%s: curl failed (exit %s).\n' "$step" "$rc" >&2
    return "$rc"
  }
}

skill_json() {
  local step="$1" program="$2"
  shift 2
  if ! command -v node >/dev/null; then
    printf '%s: node is not installed.\n' "$step" >&2
    return 127
  fi
  node -e '
    const fs = require("node:fs");
    const step = process.argv.splice(1, 1)[0];
    const fail = (reason) => { console.error(`${step}: ${reason}.`); process.exit(1); };
    function readJson(fd, source) {
      let raw;
      try { raw = fs.readFileSync(fd, "utf8"); }
      catch { fail(`could not read ${source}`); }
      try { return JSON.parse(raw); }
      catch { fail(`invalid JSON from ${source}`); }
    }
    function readResponse(status, source, fallback) {
      if (/^2[0-9]{2}$/.test(status)) return readJson(0, source);
      let reason = fallback;
      if (status === "400") {
        // Match the hub validation messages, but never print a server-supplied value.
        let error;
        try { error = JSON.parse(fs.readFileSync(0, "utf8"))?.error; }
        catch { /* Keep the generic diagnostic for an unreadable response. */ }
        if (typeof error === "string" && error.startsWith("알 수 없는 역할: ")) reason = "unknown role";
        if (error === "이 모델에서 쓸 수 없는 생각 수준이에요") reason = "unsupported effort";
      }
      fail(`${reason} (HTTP ${/^[0-9]{3}$/.test(status) ? status : "unknown"})`);
    }
    try {
  '"$program"'
    } catch {
      fail("unexpected data or unreadable local input");
    }
  ' "$step" "$@"
}

skill_create_sessions() {
  local step="$1" url="$2" include_id="${3:-}"
  local +x response
  response="$(skill_curl "$step" -X POST "$url/api/sessions" -H 'content-type: application/json' -H 'x-dispatch: 1' --data-binary @- -w '\n%{http_code}')" || return "$?"
  skill_json "$step" '
    const [httpStatus, includeId] = process.argv.slice(1);
    const r = readResponse(httpStatus, "POST /api/sessions", "server rejected the request");
    if (r.error) fail(`server rejected the request (HTTP ${httpStatus})`);
    const lines = r.sessions.map((s) => {
      const id = includeId ? `\t${s.id}` : "";
      return `${s.name}\t${s.model}\t${s.branch ?? "(project folder)"}${id}`;
    });
    for (const line of lines) console.log(line);
  ' "${response##*$'\n'}" "$include_id" <<<"${response%$'\n'*}"
}
