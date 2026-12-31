import {
  ScanAlertsError,
  type CodeHost,
  type Project,
  type PullRequest,
  type Run,
  type RunStore,
  type WorkTracker,
} from "@andy/contracts";
import { sendAlertsToFix, type FixLook, type HeadMarks } from "@andy/domain";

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
 * The build run that owns a build agent's PR, matched as the gate's `agentPr` matches its run
 * (`gate-service.ts`): a succeeded build run of this project on this branch and PR, whose ticket
 * has the branch's key. Null for any other PR, a look-alike branch, or no runs wired.
 */
async function buildRunOf(
  runs: Pick<RunStore, "get"> | null,
  tracker: Pick<WorkTracker, "getTicket">,
  project: Project,
  pr: PullRequest,
): Promise<Run | null> {
  const [, key, runId] = AGENT_RUN_BRANCH.exec(pr.headRef) ?? [];
  if (!key || !runId || pr.fromFork || !runs) return null;
  const run = await runs.get(runId);
  if (!ownsPr(run, project, pr)) return null;
  const ticket = await tracker.getTicket(run.projectId, run.ticketId ?? "");
  return ticket?.key === key ? run : null;
}

/**
 * What the PR's build run records about its head, so `merge_pr` and the Merge button judge it as
 * the gate does: a review deferral (AI-1235, ADR-0585) and a merge refused over code scanning
 * alerts (AI-1484, ADR-0730). `deferred`: this head's findings moved to follow-up tickets.
 */
export async function headMarksOf(
  ...at: Parameters<typeof buildRunOf>
): Promise<HeadMarks & { deferred: boolean }> {
  const fix = (await buildRunOf(...at))?.prFix;
  const { headSha } = at[3];
  const deferral = fix?.deferral ?? null;
  return {
    headSha,
    deferral,
    refusal: fix?.scanRefusal ?? null,
    deferred: deferral?.headSha === headSha && deferral.tickets.length > 0,
  };
}

/** What a refused merge's ticket note adds: that a fix task has its alerts, or nothing. */
export type RefusedMerge = (
  err: unknown,
  project: Project,
  repo: string,
  pr: PullRequest,
) => Promise<string>;

/**
 * AI-1484: a merge Andy or a session asked for, of a build agent's PR, that GitHub refused over
 * code scanning alerts goes to a fix task, as the gate's own refused merge does.
 */
export function refusedOverAlerts(
  runs: RunStore,
  tracker: Pick<WorkTracker, "getTicket">,
  host: Pick<CodeHost, "listHeadChecks">,
  look: FixLook,
): RefusedMerge {
  return async (err, project, repo, pr) => {
    if (!(err instanceof ScanAlertsError)) return "";
    const run = await buildRunOf(runs, tracker, project, pr);
    if (!run) return "";
    const sent = await sendAlertsToFix({ runs, host, look }, { project, repo, pr, run }, err);
    return sent ? ". The alerts go to a fix task, within the PR's fix limits" : "";
  };
}
