import { statSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rmdir, writeFile } from "node:fs/promises";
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

const statIfPresent = file => lstat(file).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

function managedParent(root, { cwd, branch, worktree }) {
  if (!worktree || typeof cwd !== "string" || /[\r\n]/.test(cwd)) return null;
  const parent = path.dirname(cwd);
  const slug = path.basename(cwd);
  if (!/^[a-z0-9-]+-\d+$/.test(slug) || branch !== `dispatch/${slug}` || cwd !== path.join(parent, slug)) return null;
  return [WORKTREES_DIR, LEGACY_WORKTREES_DIR].some(dir => parent === path.join(root, STATE_DIR, dir)) ? parent : null;
}

async function safeParent(root, parent, create = false) {
  const canonicalRoot = await realpath(root);
  for (const dir of [path.dirname(parent), parent]) {
    if (create) await mkdir(dir).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const entry = await statIfPresent(dir);
    if (!entry) return !create;
    if (!entry.isDirectory() || await realpath(dir) !== path.join(canonicalRoot, path.relative(root, dir))) return false;
  }
  return true;
}

async function worktreeTarget(root, { cwd, branch }) {
  // Git 2.34 supports porcelain without -z. A quoted or ambiguous path cannot match.
  const { stdout } = await git(root, "worktree", "list", "--porcelain");
  const records = stdout.split("\n\n").map(record => record.split("\n"));
  const matches = records.filter(record => record[0] === `worktree ${cwd}`);
  if (matches.length > 1) return null;
  const [record] = matches;

  // Verify the backlink independently so an ambiguous or stale registration cannot
  // be mistaken for an absent one.
  const common = (await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).stdout.trimEnd();
  const canonicalCommon = await realpath(common);
  const adminRoot = path.join(canonicalCommon, "worktrees");
  const adminEntry = await statIfPresent(adminRoot);
  if (adminEntry && !adminEntry.isDirectory()) return null;
  const gitfile = path.join(cwd, ".git");
  const entries = adminEntry ? await readdir(adminRoot, { withFileTypes: true }) : [];
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const admin = path.join(adminRoot, entry.name);
    if (await readMetadata(path.join(admin, "gitdir")).catch(() => null) === gitfile) candidates.push(admin);
  }

  if (!record) {
    // With no registration, only the session's known local branch can identify a checkout.
    const ref = `refs/heads/${branch}`;
    if (candidates.length || records.some(fields => fields.includes(`branch ${ref}`))) return null;
    await git(root, "show-ref", "--verify", "--hash", ref);
    return { branch };
  }

  const branchField = record.find(field => field.startsWith("branch refs/heads/"));
  const ref = branchField?.slice("branch ".length);
  const sha = record.find(field => /^HEAD [a-f0-9]{40,64}$/.test(field))?.slice(5);
  if (!ref || !sha || /^0+$/.test(sha) || candidates.length !== 1 ||
      records.some(fields => fields !== record && fields.includes(branchField))) return null;
  const [admin] = candidates;
  if (await readMetadata(path.join(admin, "HEAD")) !== `ref: ${ref}`) return null;
  const commonLink = await readMetadata(path.join(admin, "commondir"));
  if (!commonLink || await realpath(path.resolve(admin, commonLink)) !== canonicalCommon) return null;
  const lock = record.find(field => field === "locked" || field.startsWith("locked "));
  return { admin, gitfile, ref, sha, lock };
}

async function hasGitfile(cwd, registration) {
  const { admin, gitfile, lock } = registration;
  if (!admin || lock === "locked initializing" || !(await lstat(cwd)).isDirectory()) return false;
  return await readMetadata(gitfile) === `gitdir: ${admin}`;
}

async function restoredWorktree(root, session) {
  if (!sessionCwdAvailable(session.cwd)) return false;
  if (!session.worktree) return true;
  const parent = managedParent(root, session);
  if (!parent || !await safeParent(root, parent)) return false;
  const registration = await worktreeTarget(root, session);
  return !!registration && await hasGitfile(session.cwd, registration);
}

export async function recoverSessionCwd(root, session, canRecover) {
  const { cwd } = session;
  try {
    if (sessionCwdAvailable(cwd)) return await restoredWorktree(root, session);
    const parent = managedParent(root, session);
    if (!parent || !await safeParent(root, parent)) return false;
    const target = await worktreeTarget(root, session);
    if (!target || target.lock || !canRecover()) return false;
    const { admin, gitfile, ref, sha } = target;
    if (admin) {
      if (!(await lstat(path.join(admin, "index"))).isFile()) return false;
      const { stdout } = await git(root, `--git-dir=${admin}`, "ls-files", "--unmerged");
      // checkout-index skips unmerged entries and can still exit successfully.
      if (stdout) return false;
    }
    if (!canRecover() || !await safeParent(root, parent, true) || !canRecover()) return false;

    // Reserve the absent path so neither recovery mode takes over an existing directory.
    try { await mkdir(cwd); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      return await restoredWorktree(root, session);
    }
    const created = await lstat(cwd);
    if (!created.isDirectory() || await realpath(cwd) !== cwd) return false;
    if (!admin) {
      try {
        await git(root, "worktree", "add", "--no-guess-remote", "--", cwd, target.branch);
      } catch (error) {
        // A competing checkout can claim the branch after validation. Release only
        // the empty directory we reserved, so a later resume can try again.
        const entry = await statIfPresent(cwd);
        if (entry?.dev === created.dev && entry.ino === created.ino) await rmdir(cwd).catch(() => {});
        throw error;
      }
      return await restoredWorktree(root, session);
    }

    // Keep the registered branch and index. Without --force, checkout-index also
    // keeps any files created concurrently.
    await git(cwd, `--git-dir=${admin}`, "--work-tree=.", "checkout-index", "--all");
    const current = await worktreeTarget(root, session);
    if (current?.admin !== admin || current.ref !== ref || current.sha !== sha || current.lock) return false;
    const entry = await lstat(cwd);
    if (!entry.isDirectory() || entry.dev !== created.dev || entry.ino !== created.ino) return false;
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
