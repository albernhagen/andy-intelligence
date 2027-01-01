import type { ChangedFile, CodeHost, Listing, Project, PullRequest } from "@andy/contracts";
import {
  DomainError,
  judgeAccess,
  judgeWorkflows,
  type AccessVerdict,
  type WorkflowChecks,
} from "@andy/domain";

/** Reads of a PR's head that `PullRequestMerger` judges it by (split from merge.ts). */

/**
 * The PR's own diff Andy's click approves (AI-388). Refused when the host can't show all of it
 * (the approval couldn't be pinned), or when the head moved while it was read.
 */
export async function approvedDiffOf(
  host: Pick<CodeHost, "diffDigest" | "getPullRequest">,
  repo: string,
  pr: PullRequest,
): Promise<string> {
  const digest = await host.diffDigest(repo, pr.number);
  if (!digest) {
    throw new DomainError(
      "invalid_field",
      `PR #${pr.number}'s diff can't be read in full (binary or very large files), so a merge from here can't be pinned to what you approved: merge it in GitHub`,
    );
  }
  const again = await host.getPullRequest(repo, pr.number);
  if (again?.headSha !== pr.headSha) {
    throw new DomainError("invalid_field", `PR #${pr.number} changed while it was read: try again`);
  }
  return digest;
}

/**
 * AI-1434 (ADR-0745): the PR's workflow edits that add no access and that both reviews started from
 * the default branch passed. Off Autopilot every workflow change holds, so nothing is read.
 */
export async function clearedWorkflows(
  host: Pick<CodeHost, "readFile">,
  checks: WorkflowChecks | null,
  at: {
    project: Pick<Project, "id" | "autopilot">;
    repo: string;
    pr: Pick<PullRequest, "number" | "headSha" | "baseRef">;
    files: Listing<ChangedFile>;
  },
): Promise<string[]> {
  const { project, repo, pr, files } = at;
  if (project.autopilot !== true) return [];
  const head = { projectId: project.id, repo, pr, files: files.items };
  const { cleared, notes } = await judgeWorkflows(host, checks, head);
  if (notes.length > 0) {
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "workflow changes wait for Andy",
        component: "merge-pr",
        repo,
        pr: pr.number,
        notes,
      }),
    );
  }
  return cleared;
}

/** AI-1506 (ADR-0748): what the security review of this head said about who gets more access. */
export function accessOf(
  host: Pick<CodeHost, "reviewComment">,
  checks: WorkflowChecks | null,
  at: {
    project: Pick<Project, "id">;
    repo: string;
    pr: Pick<PullRequest, "number" | "headSha">;
    files: Listing<ChangedFile>;
  },
): Promise<AccessVerdict> {
  const { repo, pr, files } = at;
  const kept = checks
    ? () => checks.securityReview({ projectId: at.project.id, repo, pr, files })
    : null;
  return judgeAccess(host, kept, { repo, pr, files: files.items });
}
