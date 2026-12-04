// Closes board tasks whose work already landed (#930). Leads often merge and forget `set_task done`, so open
// tasks sat in 확인 필요 as "지연" for days. The server checks open plan-to-merge tasks on a timer and moves one to
// done only with evidence, kept in `mergeCheck.evidence` (metadata only: commit, PR or issue number):
//   (a) the task's own work is on the integration branch: a branch it names made commits of its own and they are
//       on the verified base, or, for a task in review/test/merge, the commit hash it names is there.
//       A fresh branch with no commits, or a hash named during plan/impl, is an ancestor of develop too, so that
//       alone proves nothing;
//   (b) when the task names no candidate, a merged PR is tied to its own issue or the issue is closed.
//       PR numbers are never compared with issue numbers.
// The task's own issue is the one its branch names, else a `#N` that starts ("#879 세션 보드…") or ends ("… (#930)")
// its title. Other `#N` in a title ("(#879 회귀 수정)", "PR #907 …") only mention other work and are no evidence.
// A GitHub PR card blocked in merge also qualifies with a reviewed full SHA on live origin/develop.
// Without evidence the task stays open and `autoCheck.reason` says why.
import { issueNumber, issueOfBranch } from "./ledger.js";
import { isCommitSha, isFullCommitSha } from "./git.js";

const AUTO_CLOSE_STAGES = new Set(["plan", "impl", "review", "test", "merge"]);
/** Stages where a commit hash the task names counts as its finished work. */
const HASH_STAGES = new Set(["review", "test", "merge"]);

const blockedMerge = task => task.stage === "blocked" && task.stages?.at(-2)?.stage === "merge";
export const reviewedMerge = task => !task.localIntegration && isFullCommitSha(task.commit) &&
  (task.stage === "merge" || blockedMerge(task));
export const shouldAutoClose = task => AUTO_CLOSE_STAGES.has(task.stage) || reviewedMerge(task);
export const CHECKOUT_PENDING_NOTE = "기본 체크아웃 갱신과 병합 후 명령 실행을 확인해야 해요. 서비스 재시작은 사용자가 결정해요.";

const TRAILING = /(?:^|[^\w&])\(?#(\d{1,7})\)?\s*$/;
// Leads also start a task title with its issue ("#879 세션 보드 대시보드 카드화"); a leading "PR #N" is a PR, not an issue.
const LEADING = /^\s*#(\d{1,7})(?=\s|$)/;

/** The issue a task works on: the one its commit branch names, else a `#N` that starts or ends its title; or null. */
export function taskIssue(t) {
  const own = issueOfBranch(t?.commit);
  if (own) return own;
  const title = String(t?.title || "");
  const m = LEADING.exec(title) ?? TRAILING.exec(title);
  return m ? issueNumber(Number(m[1])) || null : null;
}

const LOCAL_SYNC_EVIDENCE = {
  behind: "fast-forward가 필요해요",
  ahead: "브랜치에 원격에 없는 커밋이 있어요",
  diverged: "브랜치와 원격의 이력이 갈라졌어요",
  missing: "브랜치가 없어요",
  unknown: "브랜치의 동기화 상태를 확인하지 못했어요",
};

/**
 * Evidence that a task's work landed. A named candidate needs its own proof from verifyMerged.
 * Without a candidate, a merged PR or closed issue can prove the task is finished.
 */
export async function closeEvidence(t, { verify, branchState = async () => null, prs, issueState }) {
  const issue = taskIssue(t);
  const commit = typeof t.commit === "string" ? t.commit.trim() : "";
  const open = reason => ({ ok: false, reason: `병합 근거가 없어 열어 뒀어요: ${reason}`.slice(0, 200) });
  if (t.localIntegration && (t.stage !== "merge" || !isFullCommitSha(commit))) {
    return open("로컬 전용 작업은 병합 단계에서 검토한 전체 커밋 SHA가 필요해요");
  }
  if (t.stage === "blocked" && !reviewedMerge(t)) return open("병합 단계에서 검토한 전체 SHA가 없어요");
  if (commit) {
    const isBranch = !isCommitSha(commit);
    let state;
    if (isBranch) {
      state = await branchState(commit);
      if (state === "empty") return open(`${commit} 브랜치에 새 커밋이 없어요`);
      if (state !== "merged" && state !== "open") return open(`${commit} 브랜치 상태를 확인하지 못했어요`);
    } else if (!HASH_STAGES.has(t.stage) && !blockedMerge(t)) return open("계획·구현 단계라 커밋만으로 닫지 않았어요");

    const check = await verify(commit);
    if (!check?.ok) return open(check?.reason || "커밋 병합을 확인하지 못했어요");
    if (blockedMerge(t) && !check.remoteTip) return open("원격 origin/develop에서 커밋을 확인하지 못했어요");
    if (isBranch && (check.branchHasCommits === false || (state === "open" && !check.branchHasCommits))) {
      return open(`${commit} 브랜치에 새 커밋이 없어요`);
    }
    const target = check.remoteTip ? `${check.remote ?? "origin"}/${check.base}` : check.base;
    const sync = LOCAL_SYNC_EVIDENCE[check.localSync];
    const evidence = `커밋 ${String(check.commit).slice(0, 7)}이 ${target}에 있어요` +
      (sync ? ` · 로컬 ${check.base} ${sync}` : "");
    return { ok: true, via: "commit", commit: check.commit, base: check.base, evidence,
      ...(check.remoteTip && { remoteTip: check.remoteTip, localSync: check.localSync }),
      ...(check.remote && { remote: check.remote }) };
  }

  if (!issue) return { ok: false, reason: "커밋과 이슈 번호가 없어 자동으로 닫지 못했어요" };
  const hit = Array.isArray(prs) && prs.find(p => p.pr.state === "merged" && p.issues?.has?.(issue));
  if (hit) return { ok: true, via: "pr", pr: hit.pr.number, evidence: `PR #${hit.pr.number}이 병합됐어요` };
  if ((await issueState(issue)) === "closed") return { ok: true, via: "issue", issue, evidence: `이슈 #${issue}이 닫혔어요` };
  return open(`${Array.isArray(prs) ? "" : "PR 정보를 읽지 못했어요 · "}#${issue}에 병합된 PR이나 닫힌 이슈가 없어요`);
}
