import { ownGitEnv, runCli } from "./cli.js";
import { isFullCommitSha } from "./git.js";

// Invoked by the merge role after the review, duplicate-PR and risky-lane checks.
export async function mergeReviewedPr(cwd, pr, reviewedSha, run = runCli) {
  const fail = reason => ({ ok: false, reason });
  if (!cwd || !/^[1-9][0-9]*$/.test(pr ?? "") || !isFullCommitSha(reviewedSha)) {
    return fail("PR 번호와 검토한 전체 SHA가 필요해요.");
  }

  const sha = reviewedSha.toLowerCase();
  const gh = async (...args) => JSON.parse((await run("gh", ["api", ...args],
    { cwd, env: ownGitEnv(), timeout: 15000 })).stdout);

  try {
    const current = await gh(`repos/{owner}/{repo}/pulls/${pr}`, "--jq",
      "{base: .base.ref, repo: .base.repo.full_name, head: .head.sha, state}");
    if (current.base !== "develop") return fail("PR의 대상 브랜치가 develop이 아니에요.");
    if (current.head !== sha || current.state !== "open") return fail("열린 PR과 검토한 SHA를 다시 확인해 주세요.");
    if (!/^[\w.-]+\/[\w.-]+$/.test(current.repo ?? "")) return fail("PR의 저장소를 확인하지 못했어요.");

    // The installed gh may lack --match-head-commit. GitHub's merge endpoint
    // checks the SHA in the mutation even if the head changes after the GET.
    const result = await gh("--method", "PUT", `repos/${current.repo}/pulls/${pr}/merge`,
      "-f", "merge_method=merge", "-f", `sha=${sha}`, "--jq", "{merged, sha}");
    if (result.merged === true && isFullCommitSha(result.sha)) return { ok: true, commit: result.sha };
  } catch (error) {
    if (/\bHTTP 409\b/.test(error.stderr ?? "")) return fail("PR의 끝 커밋이 병합 요청 전에 바뀌었어요.");
  }
  return fail("검토한 커밋의 원격 병합을 확인하지 못했어요.");
}

if (import.meta.main) {
  const result = await mergeReviewedPr(process.argv[2], process.argv[3], process.argv[4]);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
