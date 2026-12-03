import { statSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownGitEnv, runCli } from "./cli.js";
import { LEGACY_WORKTREES_DIR, STATE_DIR, WORKTREES_DIR } from "./paths.js";

export const CWD_ERROR = "세션 작업 폴더를 찾을 수 없어요";

export function sessionCwdAvailable(cwd) {
  if (cwd == null) return true; // Older callers could omit the spawn cwd.
  try { return statSync(cwd).isDirectory(); } catch { return false; }
}

const git = (cwd, ...args) => runCli("git", ["-C", cwd, ...args], { env: ownGitEnv(), maxBuffer: 32 << 20 });
const readMetadata = async file => (await lstat(file)).isFile() ? (await readFile(file, "utf8")).trimEnd() : null;

async function managedWorktree(root, { cwd, branch, worktree }) {
  if (!worktree || typeof cwd !== "string") return null;
  const parent = path.dirname(cwd);
  const slug = path.basename(cwd);
  if (!/^[a-z0-9-]+-\d+$/.test(slug) || branch !== `dispatch/${slug}` || cwd !== path.join(parent, slug)) return null;
  if (![WORKTREES_DIR, LEGACY_WORKTREES_DIR].some(dir => parent === path.join(root, STATE_DIR, dir))) return null;
  const canonicalRoot = await realpath(root);
  if (await realpath(parent) !== path.join(canonicalRoot, path.relative(root, parent))) return null;

  // Git 2.34 supports porcelain without -z. A quoted or ambiguous path cannot match.
  if (/[\r\n]/.test(cwd)) return null;
  const { stdout } = await git(root, "worktree", "list", "--porcelain");
  const records = stdout.split("\n\n").map(record => record.split("\n"));
  const location = `worktree ${cwd}`;
  const branchField = `branch refs/heads/${branch}`;
  const matching = records.filter(record => record[0] === location || record.includes(branchField));
  if (matching.length !== 1 || matching[0][0] !== location || !matching[0].includes(branchField)) return null;
  const record = matching[0];
  const sha = record.find(field => /^HEAD [a-f0-9]{40,64}$/.test(field))?.slice(5);
  if (!sha || /^0+$/.test(sha)) return null;

  // Reuse Git's registered admin directory and index. A forced worktree add would discard
  // the index and can bypass Git's protection for a branch checked out at another location.
  const common = (await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).stdout.trimEnd();
  const adminRoot = path.join(await realpath(common), "worktrees");
  if (await realpath(adminRoot) !== adminRoot) return null;
  const gitfile = path.join(cwd, ".git");
  const entries = await readdir(adminRoot, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const admin = path.join(adminRoot, entry.name);
    if (await readMetadata(path.join(admin, "gitdir")).catch(() => null) === gitfile) candidates.push(admin);
  }
  if (candidates.length !== 1) return null;
  const [admin] = candidates;
  if (await readMetadata(path.join(admin, "HEAD")) !== `ref: refs/heads/${branch}`) return null;
  const lock = record.find(field => field === "locked" || field.startsWith("locked "));
  return { admin, gitfile, sha, lock };
}

async function hasGitfile(cwd, registration) {
  const { admin, gitfile, lock } = registration;
  if (lock === "locked initializing" || !(await lstat(cwd)).isDirectory()) return false;
  return await readMetadata(gitfile) === `gitdir: ${admin}`;
}

async function restoredWorktree(root, session) {
  if (!sessionCwdAvailable(session.cwd)) return false;
  if (!session.worktree) return true;
  const registration = await managedWorktree(root, session);
  return !!registration && await hasGitfile(session.cwd, registration);
}

export async function recoverSessionCwd(root, session, canRecover) {
  const { cwd } = session;
  try {
    if (sessionCwdAvailable(cwd)) return await restoredWorktree(root, session);
    const registration = await managedWorktree(root, session);
    if (!registration || registration.lock || !canRecover()) return false;
    const { admin, gitfile, sha } = registration;
    if (!(await lstat(path.join(admin, "index"))).isFile() || !canRecover()) return false;

    // mkdir reserves an absent path without following links or taking over an existing
    // directory. checkout-index without --force keeps any files created concurrently.
    try { await mkdir(cwd); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      return await restoredWorktree(root, session);
    }
    const created = await lstat(cwd);
    if (!created.isDirectory() || await realpath(cwd) !== cwd) return false;
    await git(cwd, `--git-dir=${admin}`, "--work-tree=.", "checkout-index", "--all");
    const current = await managedWorktree(root, session);
    if (current?.admin !== admin || current.sha !== sha || current.lock) return false;
    const target = await lstat(cwd);
    if (!target.isDirectory() || target.dev !== created.dev || target.ino !== created.ino) return false;
    await writeFile(gitfile, `gitdir: ${admin}\n`, { flag: "wx" });
    return true;
  } catch {
    // Another process may have restored the registration while we were checking it.
    return restoredWorktree(root, session).catch(() => false);
  }
}

export async function refreshSessionCwds(hub) {
  for (const session of hub.sessions) {
    const { id, updatedAt, cwd, branch, error } = session;
    const failed = () => !hub.stopping && hub.get(id) === session && session.status === "error" &&
      session.cwdMissing === true && !hub.live.get(id)?.cwdRecovery && !hub.live.get(id)?.proc;
    if (!failed()) continue;
    const restored = await restoredWorktree(hub.root, session).catch(() => false);
    if (restored && failed() && session.updatedAt === updatedAt && session.cwd === cwd &&
        session.branch === branch && session.error === error) {
      delete session.cwdMissing;
      hub.touch(session, { status: "idle", error: null });
    }
  }
}
