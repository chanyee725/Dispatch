import { realpath } from "node:fs/promises";
import path from "node:path";
import { ownGitEnv, runCli } from "./cli.js";

// Run inside the merge session's sandbox. The board supplies the pinned live
// origin/develop tip after proving the reviewed commit is reachable from it.
async function syncCheckout(root, remoteTip) {
  const fail = reason => ({ ok: false, reason });
  if (!root || !/^[0-9a-f]{40}$/.test(remoteTip ?? "")) return fail("검증된 원격 커밋을 확인하지 못했어요.");

  let reason = "프로젝트 기본 체크아웃을 확인하지 못했어요.";
  try {
    const cwd = await realpath(root);
    const env = { ...ownGitEnv(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
    const git = async (...args) => (await runCli("git", args, { cwd, env })).stdout;
    const [top, common] = (await git("rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir")).trimEnd().split(/\r?\n/);
    if (!top || !common || path.resolve(top) !== cwd || await realpath(common) !== path.join(cwd, ".git")) return fail(reason);

    reason = "기본 체크아웃에서 develop 브랜치를 사용 중인지 확인하지 못했어요.";
    if ((await git("rev-parse", "--symbolic-full-name", "HEAD")).trim() !== "refs/heads/develop") {
      return fail("기본 체크아웃이 develop 브랜치에 있지 않아요.");
    }
    reason = "기본 체크아웃의 변경을 확인하지 못했어요.";
    if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
      return fail("기본 체크아웃에 커밋되지 않은 변경이 있어요.");
    }
    reason = "기본 체크아웃을 검증된 원격 커밋으로 fast-forward할 수 없어요.";
    await git("merge-base", "--is-ancestor", "HEAD", remoteTip);

    reason = "기본 체크아웃의 fast-forward가 실패했어요.";
    await git("-c", "submodule.recurse=false", "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", remoteTip);
    if ((await git("rev-parse", "HEAD")).trim() !== remoteTip) return fail(reason);
    return { ok: true, commit: remoteTip };
  } catch {
    return fail(reason);
  }
}

if (import.meta.main) {
  const result = await syncCheckout(process.argv[2], process.argv[3]);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
