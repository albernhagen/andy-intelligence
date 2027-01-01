import {
  notFound,
  type CodeHost,
  type EventActor,
  type Project,
  type PullRequest,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { latestMergedPr } from "./conflict-source";
import { isInFlight } from "./dispatch-caps";
import { mainRetryOf, spendMainRetry, stoppedFixOf } from "./main-fixed-checks";
import { fixRunsOf } from "./fix-cap-note";
import { requireCan } from "./permissions";
import { repoOfPullRequestUrl } from "./pull-request-sweep";
import type { RunService } from "./runs";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY, syncsInLastDay, syncsOfPrInLastDay } from "./sync-cap";
import type { SyncFlags } from "./sync-flag-clearer";
import { dropFlag } from "./sync-flags";
import { DomainError } from "./tickets";

/** What `requestUpdateFromMain` reads and writes: the dispatcher's own parts. */
export interface UpdateRequestDeps {
  tracker: Pick<
    WorkTracker,
    | "getProject"
    | "getTicket"
    | "getLatestPullRequest"
    | "updateTicket"
    | "addComment"
    | "listQuestions"
  >;
  runStore: Pick<RunStore, "listForTicket" | "update">;
  runs: Pick<RunService, "startSync">;
  host: Pick<CodeHost, "getPullRequest" | "headContains" | "listCommitsBetween"> | null;
  now: () => Date;
  flags: Pick<SyncFlags, "clear">;
  /** The build run's PR when it is still open and ours (`SyncRuns.openPr`). */
  openPr: (repo: string, run: Run) => Promise<PullRequest | null>;
}

/** What an update from main settles on a flagged ticket; null when the flag is about none. */
type UpdateFlag = { cause: "sync_cap" | "sync_stopped" } | { cause: "fix_stopped"; fix: Run };

function updateFlagOf(ticket: Ticket, ticketRuns: readonly Run[]): UpdateFlag | null {
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || !reason) return null;
  if (reason.kind === "system") {
    const { cause } = reason;
    return cause === "sync_cap" || cause === "sync_stopped" ? { cause } : null;
  }
  const fix = stoppedFixOf(ticket, ticketRuns);
  return fix ? { cause: "fix_stopped", fix } : null;
}

/**
 * AI-658: Andy's "Start an update from main": one more update from main on a flagged ticket's PR.
 * On a `sync_cap` flag it is outside the daily cap and the 24-hour reset (ADR-0191: only automatic
 * spend is capped). AI-1529 (ADR-0765): on a `sync_stopped` flag, or that of a fix task failing
 * tests stopped or its second try on a stronger model (AI-1547, ADR-0780), it is inside the daily
 * cap, and it is the head's one retry: none follows on its own. Refused for any other flag, when a
 * task is already running on the ticket, or when it has no open PR. Pause and the quota reserve
 * don't stop it; builds off or the global cap do
 * (`RunService.startSync`). The flag clears once the task starts.
 */
export async function requestUpdateFromMain(
  d: UpdateRequestDeps,
  projectId: string,
  ticketId: string,
  actor: EventActor,
): Promise<Run> {
  requireCan(actor, "start_run", projectId);
  const project = await d.tracker.getProject(projectId);
  const ticket = await d.tracker.getTicket(projectId, ticketId);
  if (!project || !ticket) throw notFound("ticket", ticketId);
  const ticketRuns = await d.runStore.listForTicket(projectId, ticketId);
  const flag = updateFlagOf(ticket, ticketRuns);
  if (!flag) {
    throw new DomainError(
      "not_acceptable",
      `${ticket.key} isn't waiting on the update cap, a stopped update from main or a fix task that failing tests stopped`,
    );
  }
  const repo = project.repos[0];
  if (!d.host || !repo) {
    throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
  }
  const now = d.now();
  if (ticketRuns.some((r) => r.step === "sync" && isInFlight(r, now))) {
    throw new DomainError("run_limit", `an update from main is already running on ${ticket.key}`);
  }
  const found = await updatablePr(d, project, ticket, ticketRuns);
  if (!found) {
    throw new DomainError("not_acceptable", `${ticket.key} has no open PR to update from main`);
  }
  const { pr, buildRunId } = found;
  await refuseIfUpToDate(d.host, repo, pr, flag);
  const today = buildRunId
    ? syncsInLastDay(ticketRuns, buildRunId, now)
    : syncsOfPrInLastDay(ticketRuns, pr.url, now);
  if (flag.cause !== "sync_cap" && today >= MAX_SYNC_RUNS_PER_PR_PER_DAY) {
    throw new DomainError(
      "run_limit",
      `PR #${pr.number} already had ${MAX_SYNC_RUNS_PER_PR_PER_DAY} updates from main in 24 hours`,
    );
  }
  const started = await d.runs.startSync(projectId, ticketId, {
    buildRunId,
    pullRequest: pr.url,
    number: pr.number,
    branch: pr.headRef,
    headSha: pr.headSha,
    mergedPr: await latestMergedPr(d.host, repo, pr.headSha, pr.baseRef),
  });
  console.log(
    JSON.stringify({
      severity: "INFO",
      message: "update from main started by request",
      component: "sync-runs",
      ticket: ticket.key,
      pr: pr.number,
      runId: started.id,
    }),
  );
  // The task is running: a tracker error here must not report a failed start. The tick's later
  // push or reset path clears a stale flag.
  try {
    const fixes = fixRunsOf(ticketRuns, buildRunId, buildRunId ? null : pr.url);
    await settleFlag(d, ticket, pr, flag, fixes);
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "update from main started; clearing its flag failed",
        component: "sync-runs",
        ticket: ticket.key,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  return started;
}

/** A stopped fix's PR that already has main: nothing would merge, and its flag would clear. */
async function refuseIfUpToDate(
  host: Pick<CodeHost, "headContains">,
  repo: string,
  pr: PullRequest,
  flag: UpdateFlag,
): Promise<void> {
  if (flag.cause !== "fix_stopped") return;
  if ((await host.headContains(repo, pr.headSha, pr.baseRef)) !== true) return;
  throw new DomainError(
    "not_acceptable",
    `PR #${pr.number} already has the latest ${pr.baseRef}, so an update would change nothing; the failing tests are still to be fixed`,
  );
}

/**
 * The started task replaces the flag. A stopped fix it retries is marked so (`mainRetryAt`) only
 * when it may have that retry (`mainRetryOf`); else it still counts against the PR's fix tasks.
 */
async function settleFlag(
  d: UpdateRequestDeps,
  ticket: Ticket,
  { number, headSha }: Pick<PullRequest, "number" | "headSha">,
  flag: UpdateFlag,
  fixes: readonly Run[],
): Promise<void> {
  if (flag.cause === "sync_cap") {
    await d.flags.clear(ticket, number, true);
    return;
  }
  if (flag.cause === "fix_stopped" && mainRetryOf(fixes, headSha)?.id === flag.fix.id)
    await spendMainRetry(d.runStore, flag.fix, d.now());
  const said = `An update from main for PR #${number} was started by hand, so its flag is cleared. If it stops too, the ticket comes back here.`;
  await dropFlag(d.tracker, ticket, d.now(), said);
}

/**
 * The ticket's open PR an update from main may push to: its newest build run's PR (an agent PR),
 * else its linked PR when that is an open session branch of the project's repo (as the tick picks
 * them). Null when neither is open.
 */
async function updatablePr(
  d: UpdateRequestDeps,
  project: Project,
  ticket: Ticket,
  ticketRuns: readonly Run[],
): Promise<{ pr: PullRequest; buildRunId: string | null } | null> {
  const repo = project.repos[0];
  if (!d.host || !repo) return null;
  const build = ticketRuns.find(
    (r) => r.step === "build" && r.status === "succeeded" && !!r.links.pullRequest,
  );
  const agentPr = build?.branch && build.outcome === null ? await d.openPr(repo, build) : null;
  if (agentPr && build) return { pr: agentPr, buildRunId: build.id };
  const link = await d.tracker.getLatestPullRequest(project.id, ticket.id);
  if (!link || link.state !== "open") return null;
  const pr = await d.host.getPullRequest(repo, link.number);
  return pr && isSessionPr(pr, link.url, repo) ? { pr, buildRunId: null } : null;
}

/** A linked PR a session's update from main may push to (the tick's rules, minus the draft one). */
function isSessionPr(pr: PullRequest, linkUrl: string, repo: string): boolean {
  return (
    pr.state === "open" &&
    pr.url === linkUrl &&
    !pr.fromFork &&
    pr.intoDefaultBranch &&
    !pr.headRef.startsWith("agent/") &&
    repoOfPullRequestUrl(pr.url)?.toLowerCase() === repo.toLowerCase()
  );
}
