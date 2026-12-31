// Part of the run service (AI-1495, ADR-0742): agent jobs GitHub never gives a runner.
import {
  ACTIVE_RUN_STATUSES,
  WorkTrackerError,
  type AgentJob,
  type Executor,
  type Run,
  type RunExecutor,
  type RunHandle,
  type RunPatch,
} from "@andy/contracts";
import { isPastDeadline } from "../dispatch-caps";
import { evidenceLine } from "../failure-cause";
import { needsYouReasonOf } from "../needs-you-reason";
import { RUNNER_CHECK_MS, RUNNER_WAIT_MAX_MS, runnerWaitAction, waitsForRunner } from "../watchdog";
import { handleOf } from "./result-checks";
import { log, type RunCaller } from "./shared";
import { RunWatchdog } from "./watchdog";

/** What a runner check did. `waiting`: another check is queued. */
export type RunnerCheckOutcome =
  "unknown" | "settled" | "started" | "waiting" | "restarted" | "flagged" | "failed";

const WAIT_MINUTES = RUNNER_WAIT_MAX_MS / 60_000;
const NOT_STARTED = `GitHub is not starting the job: it stayed in GitHub's queue for more than ${WAIT_MINUTES} minutes, twice`;

const sameExecutor = (a: RunExecutor, b: RunExecutor) =>
  a.repo.toLowerCase() === b.repo.toLowerCase() && a.ref === b.ref && a.externalId === b.externalId;

/**
 * Agent jobs that never leave GitHub's queue. A dispatched run is looked at each minute until its
 * agent job started (`runnerWaitSince` cleared). Queued for over 10 minutes: the run keeps its
 * record, slot, file lease and attempt, its GitHub run is cancelled and it is dispatched again,
 * once. The second job stuck the same way ends the run and flags its ticket. Nothing here touches
 * a job seen as started. The checks end with the run's deadline, which `checkDeadline` settles.
 * One more look is queued at dispatch, in case an outage drops a check and ends the chain.
 */
export abstract class RunRunnerWaits extends RunWatchdog {
  /** One look at a run's agent job; throws only when the store or the queue does. */
  async checkRunner(runId: string): Promise<RunnerCheckOutcome> {
    const run = await this.runs.get(runId);
    if (!run) return "unknown";
    const { executor } = this;
    // Past its deadline, `checkDeadline` settles the run.
    if (!executor || !waitsForRunner(run) || isPastDeadline(run, this.now())) return "settled";
    const restart = run.runnerRestart;
    if (restart && !run.executor) return this.resumeRestart(executor, run, restart);
    const handle = handleOf(run);
    if (!handle || !run.executor) return "settled";
    const action = runnerWaitAction(run, await this.readJob(executor, handle), this.now());
    switch (action) {
      case "started":
        return (await this.patchActive(run, { runnerWaitSince: null })) ? "started" : "settled";
      case "wait":
        await this.queueRunnerCheck(run.id);
        return "waiting";
      case "restart":
        return this.restartJob(executor, run, run.executor);
      case "give_up":
        return this.giveUp(executor, run, handle);
    }
  }

  /** The agent job, `pending` when GitHub can't be read now: the next check asks again. */
  private async readJob(executor: Executor, handle: RunHandle): Promise<AgentJob> {
    try {
      return await executor.agentJob(handle);
    } catch (err) {
      log("WARNING", "agent job unreadable", { runId: handle.runId, error: String(err) });
      return { state: "pending", queuedSince: null };
    }
  }

  /** Patches the run while it is active; null when it ended or another check got there first. */
  private async patchActive(run: Run, patch: RunPatch): Promise<Run | null> {
    try {
      return await this.runs.update(run.id, patch, ACTIVE_RUN_STATUSES);
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") return null;
      throw err;
    }
  }

  /**
   * Gives the stuck job up. The run lets go of it before it is cancelled, so the cancelled job's
   * own report can't end the task as if someone had cancelled it by hand. The time cap starts
   * over, as for any new start.
   */
  private async restartJob(
    executor: Executor,
    run: Run,
    replaced: RunExecutor,
  ): Promise<RunnerCheckOutcome> {
    const now = this.now();
    // What was left of the cap when the first job was dispatched, seconds after the task began.
    const cap =
      run.deadline && run.runnerWaitSince
        ? Date.parse(run.deadline) - Date.parse(run.runnerWaitSince)
        : null;
    const claimed = await this.patchActive(run, {
      status: "queued",
      startedAt: null,
      executor: null,
      runnerWaitSince: now.toISOString(),
      runnerRestart: { at: now.toISOString(), replaced },
      ...(cap === null ? {} : { deadline: new Date(now.getTime() + cap).toISOString() }),
    });
    if (!claimed) return "settled";
    log("WARNING", "agent job never left GitHub's queue; starting it again", {
      runId: run.id,
      externalId: replaced.externalId,
    });
    // Before anything else can fail: the first dispatch's check comes too early for this deadline.
    await this.scheduleWatchdog(claimed);
    return this.dispatchAgain(executor, claimed, replaced);
  }

  /**
   * The first job was given up, but the second one isn't dispatched. Less than a minute ago,
   * another delivery of the check may still be at it; later, it stopped midway and this one goes on.
   */
  private async resumeRestart(
    executor: Executor,
    run: Run,
    restart: NonNullable<Run["runnerRestart"]>,
  ): Promise<RunnerCheckOutcome> {
    const age = this.now().getTime() - Date.parse(restart.at);
    if (age >= RUNNER_CHECK_MS) return this.dispatchAgain(executor, run, restart.replaced);
    await this.queueRunnerCheck(run.id);
    return "waiting";
  }

  /** Cancels the replaced job, then dispatches the run again under its own id. */
  private async dispatchAgain(
    executor: Executor,
    run: Run,
    replaced: RunExecutor,
  ): Promise<RunnerCheckOutcome> {
    const { externalId } = replaced;
    try {
      await executor.cancel({ runId: run.id, externalId, url: null, executor: replaced });
    } catch (err) {
      // Never two jobs at once: the next check tries the cancel again.
      log("WARNING", "stuck agent job not cancelled", { runId: run.id, error: String(err) });
      await this.queueRunnerCheck(run.id);
      return "waiting";
    }
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    const budget = (await this.spendGate?.reservedFor(run.id)) ?? null;
    const words = `Started the ${run.step} task again: GitHub kept its job queued for more than ${WAIT_MINUTES} minutes`;
    try {
      await this.dispatchRun(run, ticket, replaced.repo, words, budget);
      return "restarted";
    } catch (err) {
      return this.dispatchFailed(run, err);
    }
  }

  /** The second dispatch was refused: `dispatchRun` failed the run, so a failure's rules apply. */
  private async dispatchFailed(run: Run, err: unknown): Promise<RunnerCheckOutcome> {
    const ended = await this.runs.get(run.id);
    // Cancelled with its ticket meanwhile: nothing to retry.
    if (ended?.status !== "failed") return "settled";
    log("ERROR", "stuck agent task not started again", { runId: run.id, error: String(err) });
    await this.closeSpend(ended);
    await this.retryOrFlag(ended, "couldn't be started again after GitHub kept its job queued");
    await this.runEnded(ended);
    return "failed";
  }

  /** The second job is stuck too: ends the run, stops the job and asks Andy; no retry. */
  private async giveUp(
    executor: Executor,
    run: Run,
    handle: RunHandle,
  ): Promise<RunnerCheckOutcome> {
    const at = this.now().toISOString();
    // Ended before the cancel, so the cancelled job's report is a duplicate. `startedAt` stays as
    // it is: null (no instructions fetched, so no model called) releases the spend reservation.
    const ended = await this.patchActive(run, {
      status: "failed",
      endedAt: at,
      error: NOT_STARTED,
      failure: { cause: "not_started", evidence: evidenceLine(NOT_STARTED), platform: false },
    });
    if (!ended) return "settled";
    log("WARNING", "agent job never left GitHub's queue twice", { runId: run.id });
    await executor
      .cancel(handle)
      .catch((err: unknown) =>
        log("ERROR", "stuck agent job not cancelled", { runId: run.id, error: String(err) }),
      );
    await this.closeSpend(ended);
    if (ended.step === "preview-check") {
      await this.flagFailedPreviewCheck(ended, "never started: GitHub is not starting its job");
    } else {
      await this.flagNeedsYou(
        ended,
        `The ${ended.step} task never started. ${NOT_STARTED} (${ended.id}). Check githubstatus.com before you start it again`,
        needsYouReasonOf(ended, "task_failed", NOT_STARTED, this.now()),
      );
    }
    await this.runEnded(ended);
    return "flagged";
  }

  /**
   * Whether the caller is the job this run gave up: its report (cancelled, or a start that lost
   * the race with the cancel) changes nothing.
   */
  protected async isReplacedJob(runId: string, caller: RunCaller): Promise<boolean> {
    const replaced = (await this.runs.get(runId))?.runnerRestart?.replaced;
    return !!replaced && sameExecutor(replaced, caller);
  }
}
