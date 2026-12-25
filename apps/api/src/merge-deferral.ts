import type { Project, PullRequest, Run, RunStore, WorkTracker } from "@andy/contracts";

/** A build agent's branch, `agent/<ticket key>/<run id>` (`check-delivery.ts`). */
const AGENT_RUN_BRANCH = /^agent\/([A-Z][A-Z0-9]{0,9}-\d+)\/([^/]+)$/;

/** A succeeded build run of this project that opened exactly this PR from this branch. */
const ownsPr = (run: Run | null, project: Project, pr: PullRequest): run is Run =>
  !!run?.ticketId &&
  run.projectId === project.id &&
  run.step === "build" &&
  run.status === "succeeded" &&
  run.branch === pr.headRef &&
  run.links.pullRequest === pr.url;

/**
 * AI-1235 (ADR-0585): the review deferral on the build run that owns a build agent's PR, matched
 * as the gate's `agentPr` matches its run (`gate-service.ts`): a succeeded build run of this
 * project on this branch and PR, whose ticket has the branch's key. So `merge_pr` and the Merge
 * button judge a deferred review as the gate does. Null for any other PR, a look-alike branch,
 * or no runs wired.
 */
export async function deferralOf(
  runs: Pick<RunStore, "get"> | null,
  tracker: Pick<WorkTracker, "getTicket">,
  project: Project,
  pr: PullRequest,
) {
  const [, key, runId] = AGENT_RUN_BRANCH.exec(pr.headRef) ?? [];
  if (!key || !runId || pr.fromFork || !runs) return null;
  const run = await runs.get(runId);
  if (!ownsPr(run, project, pr)) return null;
  const ticket = await tracker.getTicket(run.projectId, run.ticketId ?? "");
  return ticket?.key === key ? (run.prFix?.deferral ?? null) : null;
}
