import type { ChangedFile, CodeHost, Listing, Project, PullRequest } from "@andy/contracts";
import {
  CODEOWNERS_PATHS,
  baselineBranch,
  baselineOwnerFiles,
  codeownersGlobs,
  isAppBaselineUpdate,
} from "@andy/domain";

/**
 * AI-978 (ADR-0372): for a baseline update PR the App opened and alone wrote, the changed paths
 * that keep it for Andy (empty: it may merge under the mode); null for any other PR. CODEOWNERS
 * is read from the base branch, so the PR can't unprotect a path by editing it. Reads only for
 * an update branch: one open PR page, the PR's commits, three CODEOWNERS paths. Kept out of
 * `merge.ts` for its size (max-lines).
 */
export async function baselineHold(
  host: CodeHost,
  project: Project,
  repo: string,
  pr: PullRequest,
  files: Listing<ChangedFile>,
): Promise<string[] | null> {
  if (pr.fromFork || baselineBranch(pr.headRef)?.kind !== "update") return null;
  const [open, commits] = await Promise.all([
    host.listOpenPullRequestSummaries(repo),
    host.listPullRequestCommits(repo, pr.number),
  ]);
  if (!isAppBaselineUpdate(pr, open, commits)) return null;
  const codeowners = await Promise.all(
    CODEOWNERS_PATHS.map((p) => host.readFile(repo, p, pr.baseRef)),
  );
  const globs = codeowners.flatMap((text) => (text === null ? [] : codeownersGlobs(text)));
  return baselineOwnerFiles(files.items, globs, project.autopilot);
}
