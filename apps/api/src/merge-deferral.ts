import type { Project, PullRequest, RunStore } from "@andy/contracts";

/** A build agent's branch, `agent/<ticket key>/<run id>` (`check-delivery.ts`): its run id. */
const AGENT_RUN_BRANCH = /^agent\/[A-Z][A-Z0-9]{0,9}-\d+\/([^/]+)$/;

/**
 * AI-1235 (ADR-0481): the review deferral on the build run that owns a build agent's PR, matched
 * the way the gate matches its run, so `merge_pr` and the Merge button judge a deferred review
 * as the gate does. Null for any other PR, a look-alike branch, or no runs wired.
 */
export async function deferralOf(
  runs: Pick<RunStore, "get"> | null,
  project: Project,
  pr: PullRequest,
) {
  const runId = AGENT_RUN_BRANCH.exec(pr.headRef)?.[1];
  if (!runId || pr.fromFork || !runs) return null;
  const run = await runs.get(runId);
  if (
    !run ||
    run.projectId !== project.id ||
    run.step !== "build" ||
    run.branch !== pr.headRef ||
    run.links.pullRequest !== pr.url
  ) {
    return null;
  }
  return run.prFix?.deferral ?? null;
}
