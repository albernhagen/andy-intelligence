import { ReviewedCommit, type CodeHost, type Project, type SystemReviewRun } from "@andy/contracts";
import { reviewDataOf } from "./merged-pr-audit";

/**
 * Skipping a weekly review while nothing merged since the type's last one (AI-1508, ADR-0754):
 * the pass (`weekly-reviews.ts`) reads the default branch's head once per project, each task's
 * prompt carries it, and the stored run keeps it as `reviewedCommit` for the next week to compare.
 */

/** Weeks skipped at most since a type's last review (AI-1508): then it runs, findings and all. */
export const WEEKLY_REVIEW_SKIPS_MAX = 4;

/**
 * Why this week's review of a type is skipped (AI-1508), or null when it should run: the default
 * branch's `head` is still the commit the type's last review started from, and fewer than
 * WEEKLY_REVIEW_SKIPS_MAX weeks were skipped since (a not-applicable week between them doesn't
 * start the count again). The last review is the newest run an agent task landed, whatever its
 * verdict; one with no commit recorded skips nothing. `history` is the type's weekly runs, newest
 * first. Pure.
 */
export function unchangedReason(
  history: readonly SystemReviewRun[],
  head: string | null,
): string | null {
  const at = history.findIndex((r) => r.source.kind === "weekly_review" && r.source.runId);
  const last = history[at];
  if (!last || !head || last.reviewedCommit !== head) return null;
  const skips = history.slice(0, at).filter((r) => r.verdict === "skipped").length;
  if (skips >= WEEKLY_REVIEW_SKIPS_MAX) return null;
  return `No changes this week: the default branch is still at commit ${head.slice(0, 7)}, which the review of ${last.ranAt.slice(0, 10)} read.`;
}

/** The commit a weekly review task started from, as its prompt recorded it; else null. Pure. */
export function startedFromCommit(prompt: string | null): string | null {
  return ReviewedCommit.safeParse(reviewDataOf(prompt)?.commit).data ?? null;
}

/**
 * Reads the head of a project's default branch, once however many types ask: null when it can't be
 * read (logged), and for a project with several repos, where one repo's head can't say that nothing
 * merged in the others. Never throws.
 */
export function headReader(
  host: Pick<CodeHost, "getRepo" | "branchSha"> | null | undefined,
  project: Pick<Project, "id" | "repos">,
): () => Promise<string | null> {
  const [repo, ...others] = project.repos;
  let head: Promise<string | null> | null = null;
  return () =>
    (head ??=
      host && repo && others.length === 0
        ? readHead(host, project.id, repo)
        : Promise.resolve(null));
}

async function readHead(
  host: Pick<CodeHost, "getRepo" | "branchSha">,
  projectId: string,
  repo: string,
): Promise<string | null> {
  try {
    const info = await host.getRepo(repo);
    const sha = info ? await host.branchSha(repo, info.defaultBranch) : null;
    return ReviewedCommit.safeParse(sha).data ?? null;
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "default branch head not read",
        component: "weekly-reviews",
        projectId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}
