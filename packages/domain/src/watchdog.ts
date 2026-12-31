import type { AgentJob, Run, RunStatus } from "@andy/contracts";

/**
 * Run watchdog rules (M1.6b: Claude Code executor: watchdog + retry, ARCHITECTURE §7.1). Pure
 * decisions; `RunService` applies them. The watchdog looks at a run once, at its deadline.
 */

/** A first attempt plus at most one automatic retry (ADR-0028 cap). */
export const MAX_RUN_ATTEMPTS = 2;

/** What the watchdog does with a run still in flight at its deadline. */
export type DeadlineAction =
  /** The executor finished fine but the report never arrived: record the success. */
  | { kind: "heal" }
  /** The run is over or must be stopped: end it, then retry or flag Needs-you. */
  | { kind: "end"; status: "failed" | "cancelled"; cancel: boolean; error: string };

/**
 * The action for an active run at its deadline, given what the executor says about it
 * (`null` when it can't be asked: the run has no executor record, or none is connected).
 */
export function deadlineAction(executorStatus: RunStatus | null): DeadlineAction {
  switch (executorStatus) {
    case null:
      return {
        kind: "end",
        status: "failed",
        cancel: false,
        error: "couldn't be checked: GitHub isn't connected",
      };
    case "succeeded":
      return { kind: "heal" };
    case "failed":
      return { kind: "end", status: "failed", cancel: false, error: "failed without reporting" };
    case "cancelled":
      return { kind: "end", status: "cancelled", cancel: false, error: "was cancelled" };
    case "queued":
    case "running":
      return { kind: "end", status: "cancelled", cancel: true, error: "passed its deadline" };
  }
}

/** AI-1495: how long an agent job may wait in GitHub's queue before it is given up. */
export const RUNNER_WAIT_MAX_MS = 10 * 60_000;
/** AI-1495: how often a waiting job is looked at: the first look, and each next one. */
export const RUNNER_CHECK_MS = 60_000;
/**
 * AI-1495: when one more look is queued at dispatch, past the longest normal wait: each look
 * queues the next, so one lost to an outage would otherwise end them all.
 */
export const RUNNER_BACKUP_CHECK_MS = RUNNER_WAIT_MAX_MS + 2 * RUNNER_CHECK_MS;

/**
 * AI-1495: what to do with a run whose agent job isn't known to have started. `started`: stop
 * looking. `wait`: look again. `restart`: it is queued for too long, so give it a new job, once.
 * `give_up`: the second job is stuck the same way.
 */
export function runnerWaitAction(
  run: Pick<Run, "runnerWaitSince" | "runnerRestart">,
  job: AgentJob,
  now: Date,
): "started" | "wait" | "restart" | "give_up" {
  if (job.state === "started") return "started";
  const since = job.queuedSince ?? run.runnerWaitSince;
  if (job.state === "pending" || since === null) return "wait";
  if (now.getTime() - Date.parse(since) <= RUNNER_WAIT_MAX_MS) return "wait";
  return run.runnerRestart === null ? "restart" : "give_up";
}

/** AI-1495: what Andy reads while a task's agent job is queued on GitHub. */
export const WAITING_FOR_RUNNER = "waiting for a GitHub runner";

/** AI-1495: an active run whose agent job waits for a runner, so it isn't running yet. */
export function waitsForRunner(run: {
  status: string;
  runnerWaitSince?: string | null | undefined;
}): boolean {
  return (run.status === "queued" || run.status === "running") && !!run.runnerWaitSince;
}

/** After a run fails or is killed: retry once, else flag the ticket Needs-you. */
export function afterFailure(run: Pick<Run, "attempt">): "retry" | "flag" {
  return run.attempt < MAX_RUN_ATTEMPTS ? "retry" : "flag";
}
