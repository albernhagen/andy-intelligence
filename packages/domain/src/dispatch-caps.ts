import {
  RUNS_AT_ONCE_MAX,
  RUNS_AT_ONCE_UNKNOWN_QUOTA_MAX,
  type DispatchDecision,
  type DispatchIdleReason,
  type Project,
  type QuotaLevel,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { agentPrWait } from "./pr-wait";

/** Dispatch caps (ADR-0079, ADR-0028). Pure: `BuildDispatcher` gathers the counts. */

/**
 * Runs in flight across all projects (ADR-0079, AI-722): the ceiling. Every start, by hand or
 * automatic, reaches it only while a fresh quota reading shows room (`globalCap`).
 */
export const MAX_ACTIVE_RUNS_GLOBAL = RUNS_AT_ONCE_MAX;

/**
 * Runs in flight across all projects while quota is unknown, with no fresh reading (AI-722): the
 * old global cap, so a higher dial can't burn the subscription before a run reports how much is left.
 */
export const MAX_ACTIVE_RUNS_QUOTA_UNKNOWN = RUNS_AT_ONCE_UNKNOWN_QUOTA_MAX;

/**
 * Runs in flight across all projects while quota is at `warn` (AI-92): one, so parallel runs
 * started just under `pause` can't overshoot the subscription reserve (ARCHITECTURE §5).
 */
export const MAX_ACTIVE_RUNS_AT_WARN = 1;

/**
 * Agent PRs a project may have waiting for Andy, counting the runs that may open one (ADR-0079).
 * AI-1491: 50 (was 10), so a project keeps building while Andy is away.
 */
export const MAX_PRS_WAITING_PER_PROJECT = 50;

/**
 * ADR-0461: what an in-review ticket's agent PR adds to the open-PR cap, or null when it adds
 * nothing. Only the build that opened the ticket's latest PR is read (`agentPrWait`, no host
 * read). `your_merge`: the merge gate left it for Andy. `not_judged`: the gate hasn't recorded a
 * verdict yet, so it counts until it does; otherwise builds finishing before the gate runs could
 * open PRs past the cap. A PR with failed or running checks, a review finding a fix task settles,
 * a draft, an update from main or a red main adds nothing, so the fixes the platform runs on its
 * own never idle auto-build. The dispatcher and the dry run (`nextUp`) both ask this.
 */
export function capWaitOf(
  ticket: Pick<Ticket, "stage">,
  runs: readonly Run[],
): "your_merge" | "not_judged" | null {
  if (ticket.stage !== "ready_for_review") return null;
  // Newest first: only the build that opened the latest PR counts.
  const latest = runs.find((r) => r.step === "build" && r.links.pullRequest);
  if (latest === undefined) return null;
  const wait = agentPrWait(latest);
  if (wait === null) return "not_judged";
  return wait.kind === "your_merge" ? "your_merge" : null;
}

/** Whether an in-review ticket's agent PR counts toward the open-PR cap (`capWaitOf`). */
export function waitsOnAndyForCap(ticket: Pick<Ticket, "stage">, runs: readonly Run[]): boolean {
  return capWaitOf(ticket, runs) !== null;
}

export interface DispatchCounts {
  /** Runs in flight in this project, of any step. */
  projectActive: number;
  /** Runs in flight across all projects, of any step. */
  globalActive: number;
  /** Open agent PRs in this project that wait on Andy or the gate (`capWaitOf`, ADR-0461). */
  prsWaiting: number;
  /**
   * The subscription's worst quota level: `pause` stops dispatch, `warn` allows one run in flight
   * across all projects, `ok` and `unknown` don't limit it.
   */
  quotaLevel: QuotaLevel;
}

/** Whether the dispatcher may start one more run in the project, or why not. */
export function mayDispatch(
  project: Pick<Project, "paused" | "runsAtOnce">,
  counts: DispatchCounts,
): "start" | DispatchIdleReason {
  if (project.paused) return "paused";
  if (counts.projectActive >= project.runsAtOnce) return "project_cap";
  if (atGlobalCap(counts)) return "global_cap";
  // Each run in flight may open a PR, so counting them keeps the cap from being overshot.
  if (counts.prsWaiting + counts.projectActive >= MAX_PRS_WAITING_PER_PROJECT) {
    return "prs_waiting_cap";
  }
  if (counts.quotaLevel === "pause") return "quota_reserve";
  if (atWarnCap(counts)) return "quota_warn";
  return "start";
}

/**
 * A project held only by a cap across all projects: the global cap, or the warn cap (AI-92). A
 * run's end wakes these first, longest wait first (ADR-0079, AI-91).
 */
export function waitsForSlot(decision: DispatchDecision | undefined): boolean {
  return decision === "global_cap" || decision === "quota_warn";
}

/**
 * Automatic starts allowed in flight across all projects at a quota level (AI-722): the full
 * global cap only while quota reads `ok`; the old cap of 4 while it is `unknown`. `warn` and
 * `pause` have their own reasons (`quota_warn`, `quota_reserve`), checked after this.
 */
export function globalCap(quotaLevel: QuotaLevel): number {
  return quotaLevel === "ok" ? MAX_ACTIVE_RUNS_GLOBAL : MAX_ACTIVE_RUNS_QUOTA_UNKNOWN;
}

/** The global cap for the quota level reached; builds, syncs and fixes all ask this. */
export function atGlobalCap(counts: Pick<DispatchCounts, "quotaLevel" | "globalActive">): boolean {
  return counts.globalActive >= globalCap(counts.quotaLevel);
}

/** Quota at `warn` and the warn cap reached (AI-92); builds and syncs both ask this. */
export function atWarnCap(counts: Pick<DispatchCounts, "quotaLevel" | "globalActive">): boolean {
  return counts.quotaLevel === "warn" && counts.globalActive >= MAX_ACTIVE_RUNS_AT_WARN;
}

/**
 * The one definition of a run in flight (ADR-0079, ADR-0080): queued or running and not past its
 * deadline, so a lost report can't hold a slot or block a ticket until the watchdog settles it.
 * The caps, the overlap check, the in-flight view and the status line all use it.
 */
export function isInFlight(run: Pick<Run, "status" | "deadline">, now: Date): boolean {
  return (
    (run.status === "queued" || run.status === "running") &&
    (!run.deadline || Date.parse(run.deadline) > now.getTime())
  );
}

/**
 * A run still queued or running after its deadline (its step's time cap, ADR-0028): the watchdog
 * hasn't settled it, so it is stuck, not in flight (AI-1246). No deadline: never past it.
 */
export function isPastDeadline(
  run: { status: string; deadline?: string | null | undefined },
  now: Date,
): boolean {
  return (
    (run.status === "queued" || run.status === "running") &&
    !!run.deadline &&
    Date.parse(run.deadline) <= now.getTime()
  );
}

/**
 * A run that reached an executor: dispatched to the cloud executor. Per-ticket run caps count
 * these: each one may have spent quota.
 */
export function wasDispatched(run: Pick<Run, "executor">): boolean {
  return run.executor !== null;
}

/**
 * Whether a build task counts toward its ticket's build limit: it reached an executor and didn't
 * stop only for packages (AI-1465). One whose packages PR opened wrote no code, and
 * `PACKAGES_PR_LIMITS.perTicket` bounds those.
 */
export function countsTowardBuildLimit(run: Pick<Run, "executor" | "packagesRequest">): boolean {
  return wasDispatched(run) && !run.packagesRequest?.pullRequest;
}
