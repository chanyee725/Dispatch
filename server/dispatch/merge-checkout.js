import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { ownGitEnv, runCli, spawnCli } from "./cli.js";

const DEVELOP = "refs/heads/develop";
const WRONG_BRANCH = "기본 체크아웃이 develop 브랜치에 있지 않아요.";

// Git's fast-forward protects ignored files and uses the alternate index.
// A detached, private HEAD keeps the real ref update in the prepared transaction.
async function fastForwardFiles(cwd, gitDir, env, indexLock, base, tip) {
  const detached = await mkdtemp(path.join(gitDir, "dispatch-fast-forward-"));
  try {
    await writeFile(path.join(detached, "HEAD"), base + "\n");
    const config = path.join(gitDir, "config.worktree");
    if (existsSync(config)) await copyFile(config, path.join(detached, "config.worktree"));
    const sparse = path.join(gitDir, "info", "sparse-checkout");
    if (existsSync(sparse)) {
      await mkdir(path.join(detached, "info"));
      await copyFile(sparse, path.join(detached, "info", "sparse-checkout"));
    }
    await runCli("git", ["-c", "submodule.recurse=false", "-c", `core.hooksPath=${path.join(detached, "hooks")}`,
      "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", tip],
    { cwd, env: { ...env, GIT_COMMON_DIR: gitDir, GIT_DIR: detached, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: indexLock } });
  } finally {
    await rm(detached, { recursive: true, force: true });
  }
}

// Run inside the merge session's sandbox. The board supplies the pinned live
// origin/develop tip after proving the reviewed commit is reachable from it.
async function syncCheckout(root, remoteTip) {
  const fail = reason => ({ ok: false, reason });
  if (!root || !/^[0-9a-f]{40}$/.test(remoteTip ?? "")) return fail("검증된 원격 커밋을 확인하지 못했어요.");

  let reason = "프로젝트 기본 체크아웃을 확인하지 못했어요.";
  try {
    const cwd = await realpath(root);
    const gitDir = path.join(cwd, ".git");
    const env = { ...ownGitEnv(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
    const git = async (...args) => (await runCli("git", args, { cwd, env })).stdout;
    const [top, common] = (await git("rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir")).trimEnd().split(/\r?\n/);
    if (!top || !common || path.resolve(top) !== cwd || await realpath(common) !== gitDir) return fail(reason);

    reason = "기본 체크아웃에서 develop 브랜치를 사용 중인지 확인하지 못했어요.";
    if ((await git("rev-parse", "--symbolic-full-name", "HEAD")).trim() !== DEVELOP) return fail(WRONG_BRANCH);
    const base = (await git("rev-parse", "--verify", DEVELOP)).trim();
    reason = "기본 체크아웃을 검증된 원격 커밋으로 fast-forward할 수 없어요.";
    await git("merge-base", "--is-ancestor", base, remoteTip);

    reason = "기본 체크아웃의 fast-forward가 실패했어요.";
    const index = path.join(gitDir, "index");
    const indexLock = index + ".lock";
    const lock = await open(indexLock, "wx");
    let indexLocked = true;
    try {
      await lock.close();
      // Preparing an update through HEAD locks both the symref and its referent.
      // Check the resolved branch under those locks, before touching the files.
      const refs = spawnCli("git", ["update-ref", "-m", "dispatch: fast-forward", "--stdin"],
        { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
      const done = once(refs, "close").catch(() => [-1]);
      refs.stdin.on("error", () => {});
      const output = createInterface({ input: refs.stdout });
      const lines = output[Symbol.asyncIterator]();
      try {
        refs.stdin.write(`start\nupdate HEAD ${remoteTip} ${base}\nprepare\n`);
        if ((await lines.next()).value !== "start: ok" || (await lines.next()).value !== "prepare: ok") return fail(reason);
        if ((await git("rev-parse", "--symbolic-full-name", "HEAD")).trim() !== DEVELOP) return fail(WRONG_BRANCH);
        if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some(name => existsSync(path.join(gitDir, name)))) return fail(reason);
        if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
          return fail("기본 체크아웃에 커밋되지 않은 변경이 있어요.");
        }
        if (base !== remoteTip) {
          // Keep the real index locked through the ref commit.
          await copyFile(index, indexLock);
          await fastForwardFiles(cwd, gitDir, env, indexLock, base, remoteTip);
          refs.stdin.end("commit\n");
          if ((await done)[0] !== 0) return fail(reason);
          await rename(indexLock, index);
          indexLocked = false;
        }
        return { ok: true, commit: remoteTip };
      } finally {
        // EOF aborts a prepared transaction that has not been committed.
        if (!refs.stdin.writableEnded) refs.stdin.end();
        output.close();
        await done;
      }
    } finally {
      if (indexLocked) await unlink(indexLock);
    }
  } catch {
    return fail(reason);
  }
}

if (import.meta.main) {
  const result = await syncCheckout(process.argv[2], process.argv[3]);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
