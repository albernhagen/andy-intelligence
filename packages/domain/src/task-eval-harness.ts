import { DomainError } from "./errors";
import type { CaseReader } from "./task-eval-case-files";

/**
 * The platform commit a task eval run starts with (AI-882, ADR-0327), and, for a branch run, the
 * branch its procedures come from (AI-883, ADR-0389).
 */

const SHA = /^[0-9a-f]{40}$/;

/**
 * AI-883: the branch a run's procedures come from, and its harness commit. No branch, or the
 * default branch: a main run (`harnessCommit`). Another branch must be a branch of the platform
 * repo itself; a missing one refuses the run (a fork's branch is never a ref here).
 */
export async function harnessOf(
  codeHost: CaseReader,
  repo: string,
  wanted: string | null,
): Promise<{ branch: string | null; harnessSha: string | null }> {
  const info = wanted !== null ? await codeHost.getRepo(repo) : null;
  if (wanted === null || info?.defaultBranch === wanted) {
    return { branch: null, harnessSha: await harnessCommit(codeHost, repo) };
  }
  if (!info) throw new DomainError("code_host_unavailable", `can't read ${repo} to find ${wanted}`);
  const tip = await codeHost.branchSha(repo, wanted);
  if (!tip || !SHA.test(tip)) {
    throw new DomainError(
      "invalid_reference",
      `there is no branch ${wanted} on ${repo}: an eval run takes a branch of that repo only, never one from a fork or another repo`,
    );
  }
  return { branch: wanted, harnessSha: tip };
}

/**
 * AI-882: the platform repo's default-branch tip, the ref the executor workflow runs from. Null
 * when the code host can't say; the run still starts.
 */
async function harnessCommit(codeHost: CaseReader, repo: string): Promise<string | null> {
  try {
    const info = await codeHost.getRepo(repo);
    const tip = info ? await codeHost.branchSha(repo, info.defaultBranch) : null;
    return tip && SHA.test(tip) ? tip : null;
  } catch {
    return null;
  }
}
