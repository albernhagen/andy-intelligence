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
import { requireCan } from "./permissions";
import { repoOfPullRequestUrl } from "./pull-request-sweep";
import type { RunService } from "./runs";
import type { SyncFlags } from "./sync-flag-clearer";
import { DomainError } from "./tickets";

/** What `requestUpdateFromMain` reads and writes: the dispatcher's own parts. */
export interface UpdateRequestDeps {
  tracker: Pick<WorkTracker, "getProject" | "getTicket" | "getLatestPullRequest">;
  runStore: Pick<RunStore, "listForTicket">;
  runs: Pick<RunService, "startSync">;
  host: Pick<CodeHost, "getPullRequest" | "listCommitsBetween"> | null;
  now: () => Date;
  flags: Pick<SyncFlags, "clear">;
  /** The build run's PR when it is still open and ours (`SyncRuns.openPr`). */
  openPr: (repo: string, run: Run) => Promise<PullRequest | null>;
}

/**
 * AI-658: Andy's "Start an update from main" on a ticket flagged `sync_cap`: one more update
 * from main on its PR, outside the daily cap and the 24-hour reset (ADR-0191: only automatic
 * spend is capped). Refused when the ticket isn't flagged `sync_cap`, a task is already running on
 * it, or it has no open PR. Pause and the quota reserve don't stop it; builds off or the global
 * cap do (`RunService.startSync`). The cap flag clears once the task starts.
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
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || reason?.kind !== "system" || reason.cause !== "sync_cap") {
    throw new DomainError("not_acceptable", `${ticket.key} isn't waiting on the update cap`);
  }
  const repo = project.repos[0];
  if (!d.host || !repo) {
    throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
  }
  const ticketRuns = await d.runStore.listForTicket(projectId, ticketId);
  const now = d.now();
  if (ticketRuns.some((r) => r.step === "sync" && isInFlight(r, now))) {
    throw new DomainError("run_limit", `an update from main is already running on ${ticket.key}`);
  }
  const found = await updatablePr(d, project, ticket, ticketRuns);
  if (!found) {
    throw new DomainError("not_acceptable", `${ticket.key} has no open PR to update from main`);
  }
  const { pr, buildRunId } = found;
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
    await d.flags.clear(ticket, pr.number, true);
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "update from main started; clearing the cap flag failed",
        component: "sync-runs",
        ticket: ticket.key,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  return started;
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
