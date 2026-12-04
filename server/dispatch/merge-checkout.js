import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { access, copyFile, mkdtemp, open, realpath, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { ownGitEnv, runCli, spawnCli } from "./cli.js";

const DEVELOP = "refs/heads/develop";
const WRONG_BRANCH = "기본 체크아웃이 develop 브랜치에 있지 않아요.";

// A file/directory replacement can overlap an ignored path in either direction.
function pathsOverlap(a, b) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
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

    const branch = async () => (await git("symbolic-ref", "-q", "HEAD")).trim();
    const head = async () => (await git("rev-parse", "--verify", "HEAD")).trim();
    reason = "기본 체크아웃에서 develop 브랜치를 사용 중인지 확인하지 못했어요.";
    if (await branch() !== DEVELOP) return fail(WRONG_BRANCH);
    const base = (await git("rev-parse", "--verify", DEVELOP)).trim();
    reason = "기본 체크아웃을 검증된 원격 커밋으로 fast-forward할 수 없어요.";
    await git("merge-base", "--is-ancestor", base, remoteTip);

    reason = "기본 체크아웃의 fast-forward가 실패했어요.";
    // read-tree does not evaluate merge policy. Leave custom policy to a
    // native merge on develop, except --squash which this helper already overrides.
    const options = (await git("config", "--default", "", "--get", "branch.develop.mergeOptions")).trim();
    const verify = (await git("config", "--default", "false", "--type=bool", "--get", "merge.verifySignatures")).trim();
    if ((options && options !== "--squash") || verify !== "false") {
      return fail("기본 체크아웃의 병합 옵션을 적용하려면 수동 갱신이 필요해요.");
    }

    // A committed ref hook can write HEAD once the ref locks are released,
    // while the index is still locked. Defer without bypassing the hook.
    const hook = (await git("rev-parse", "--git-path", "hooks/reference-transaction")).trimEnd();
    if (existsSync(path.resolve(cwd, hook))) {
      return fail("기본 체크아웃에 reference-transaction 훅이 있어 수동 갱신이 필요해요.");
    }

    const index = path.join(gitDir, "index");
    const indexLock = index + ".lock";
    const lock = await open(indexLock, "wx");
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
        if (await branch() !== DEVELOP) return fail(WRONG_BRANCH);
        if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some(name => existsSync(path.join(gitDir, name)))) return fail(reason);
        if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
          return fail("기본 체크아웃에 커밋되지 않은 변경이 있어요.");
        }
        if (base !== remoteTip) {
          // Check existing files reflogs before Git can append to one and
          // then fail on the other. A late failure still needs recovery.
          for (const ref of ["HEAD", DEVELOP]) {
            const reflog = path.join(gitDir, "logs", ref);
            if (existsSync(reflog)) await access(reflog, constants.W_OK);
          }

          // read-tree can overwrite ignored files. Check both names and their
          // directory prefixes before asking Git to update the worktree.
          const ignored = await git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z");
          if (ignored) {
            const changed = await git("diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", base, remoteTip);
            const paths = names => names.split("\0").filter(Boolean).map(name => name.replace(/\/$/, "").normalize().toLowerCase());
            const changedPaths = paths(changed);
            if (paths(ignored).some(name => changedPaths.some(changed => pathsOverlap(name, changed)))) return fail(reason);
          }
          const staging = await mkdtemp(path.join(gitDir, "dispatch-index-"));
          try {
            // Keep the real gitdir for split-index and reftable support. An
            // independent index.lock still blocks Git checkouts after publication.
            const stagedIndex = path.join(staging, "index");
            const readTree = (from, to) => runCli("git", ["-c", "submodule.recurse=false", "read-tree", "-m", "-u", from, to],
              { cwd, env: { ...env, GIT_INDEX_FILE: stagedIndex } });
            await copyFile(index, stagedIndex);
            await readTree(base, remoteTip);
            try {
              await rename(stagedIndex, index);
            } catch (error) {
              await readTree(remoteTip, base);
              throw error;
            }

            refs.stdin.end("commit\n");
            const committed = (await done)[0] === 0;
            const current = await head().catch(() => null);
            if (current !== remoteTip) {
              // Undo our worktree update if the ref transaction failed late
              // or HEAD moved independently once the ref locks were released.
              await copyFile(index, stagedIndex);
              await readTree(remoteTip, base);
              await rename(stagedIndex, index);
            }
            if (!committed || current !== remoteTip || await branch() !== DEVELOP) return fail(reason);
          } finally {
            await rm(staging, { recursive: true, force: true });
          }
        }
        return { ok: true, commit: remoteTip };
      } finally {
        // EOF aborts a prepared transaction that has not been committed.
        if (!refs.stdin.writableEnded) refs.stdin.end();
        output.close();
        await done;
      }
    } finally {
      await unlink(indexLock);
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
