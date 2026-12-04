import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ownGitEnv, runCli } from "./cli.js";
import { allowedPushBranches } from "./settings.js";

const script = fileURLToPath(import.meta.url);
// Git's configured hook command is a shell command. Only fixed executable paths go into it.
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

/** Git 2.54+ adds the configured hook alongside existing hooks. Older Git ignores these keys. */
export function pushGuardEnv(env, root, stateFile) {
  if (!stateFile) return env;
  const index = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(index) || index < 0) return env; // Leave Git's own config error intact.
  return {
    ...env,
    DISPATCH_PUSH_ROOT: root,
    DISPATCH_PUSH_STATE: stateFile,
    GIT_CONFIG_COUNT: String(index + 2),
    [`GIT_CONFIG_KEY_${index}`]: "hook.dispatch-branch-allowlist.event",
    [`GIT_CONFIG_VALUE_${index}`]: "pre-push",
    [`GIT_CONFIG_KEY_${index + 1}`]: "hook.dispatch-branch-allowlist.command",
    [`GIT_CONFIG_VALUE_${index + 1}`]: `${quote(process.execPath)} ${quote(script)}`,
  };
}

async function commonDir(args, env) {
  const { stdout } = await runCli("git", [...args, "rev-parse", "--path-format=absolute", "--git-common-dir"], { env });
  return realpath(stdout.trimEnd());
}

async function guardPush() {
  const { DISPATCH_PUSH_ROOT: root, DISPATCH_PUSH_STATE: stateFile } = process.env;
  if (!root || !stateFile) return;
  const raw = await readFile(stateFile, "utf8").catch(error => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const allowed = allowedPushBranches(JSON.parse(raw).settings);
  if (!allowed.length) return;
  // A provider can work in another repo. Apply this project's policy only to its own Git directory and worktrees.
  const [pushing, project] = await Promise.all([
    commonDir([], process.env),
    commonDir(["-C", root], ownGitEnv()),
  ]);
  if (pushing !== project) return;

  let refs = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) refs += chunk;
  const prefix = "refs/heads/";
  for (const line of refs.trimEnd().split("\n").filter(Boolean)) {
    const [, localOid, remoteRef] = line.split(" ");
    if (!remoteRef?.startsWith(prefix) || !allowed.includes(remoteRef.slice(prefix.length)) || !localOid || /^0+$/.test(localOid)) {
      console.error("Dispatch: 허용 목록에 있는 브랜치 업데이트만 푸시할 수 있어요. 태그와 삭제는 차단돼요.");
      process.exitCode = 1;
      return;
    }
  }
}

if (import.meta.main) {
  try {
    await guardPush();
  } catch {
    console.error("Dispatch: 원격 푸시 허용 목록을 확인하지 못했어요.");
    process.exitCode = 1;
  }
}
