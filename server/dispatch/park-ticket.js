import { chatRedact } from "./chat-redact.js";
import { currentBranch, isCommitSha, resolveBranchTip, resolveCommitSha, resolveHead } from "./git.js";
import { badRequest } from "./hub-util.js";

// The source is the initial work instruction or explicit board metadata, never a session transcript.
export const parkText = text => chatRedact(typeof text === "string" ? text : "");

export function waitingReason(value, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || /[\r\n\u0085\u2028\u2029]/.test(text) || text.length > 200) {
    throw badRequest(`${label}를 한 줄로 적어 주세요 (200자 이내)`);
  }
  return parkText(text);
}

export function leadSettings(lead) {
  if (!lead) return { role: "lead" };
  const { role, model, effort, perm, issue, mode, lane, worktree } = lead;
  return { role, model, effort, perm, issue, mode, lane, worktree };
}

const branchName = value => typeof value === "string" && /^[\p{L}\p{N}_./-]{1,200}$/u.test(value) &&
  !value.startsWith("-") && !value.includes("..") && parkText(value) === value;

export async function verifiedParkRevisions(root, revisions) {
  const checked = await Promise.all(revisions.map(async revision => {
    const branch = branchName(revision?.branch) ? revision.branch : null;
    const sha = await resolveCommitSha(root, revision?.sha);
    return sha || (branch && revision.sha == null) ? { branch, sha } : null;
  }));
  return checked.filter(Boolean);
}

export async function parkRevisions(root, sessions, commits, supplied) {
  if (!Array.isArray(supplied) || supplied.length > 30 || supplied.some(r =>
    !r || (r.branch != null && !branchName(r.branch)) || typeof r.sha !== "string" || !isCommitSha(r.sha)
  )) throw badRequest("브랜치와 커밋 SHA를 확인해 주세요 (최대 30개)");

  const branches = new Set([...sessions.map(s => s.branch), ...commits.filter(c => !isCommitSha(c))].filter(branchName));
  const tips = await Promise.all([...branches].map(async branch => ({ branch, sha: await resolveBranchTip(root, branch) })));
  // A session can switch branches or detach HEAD without updating its assigned branch.
  const checkedOut = await Promise.all([...new Set(sessions.map(s => s.cwd).filter(Boolean))].map(async cwd => {
    const [branch, sha] = await Promise.all([currentBranch(cwd), resolveHead(cwd)]);
    return { branch: branch !== "HEAD" && branchName(branch) ? branch : null, sha };
  }));
  const verified = await verifiedParkRevisions(root, supplied);
  const board = await verifiedParkRevisions(root, commits.filter(isCommitSha).map(sha => ({ sha })));
  const combined = [
    ...verified,
    ...tips.filter(r => r.sha || !verified.some(s => s.branch === r.branch)),
    ...checkedOut.filter(r => r.sha),
    ...board.filter(r => ![...verified, ...tips].some(other => other.sha === r.sha)),
  ];
  return [...new Map(combined.map(r => [JSON.stringify(r), r])).values()];
}

export function restartBrief(ticket, taskId) {
  const revisions = ticket.revisions.map(({ branch, sha }) => `- ${[branch, sha].filter(Boolean).join(" ")}`).join("\n");
  return [
    ticket.commonPrompt || ticket.title,
    `[Dispatch 작업 인계]\n작업: ${ticket.title}\n보드 카드 ID: ${taskId}. 새 카드를 만들지 말고 이 ID로 set_task를 호출하라.\n보류 사유: ${ticket.reason}`,
    `브랜치와 커밋\n${revisions || "(기록 없음)"}`,
    `마지막 보드 메모\n${ticket.note || "(기록 없음)"}`,
  ].join("\n\n");
}
