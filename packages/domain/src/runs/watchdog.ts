// Part of the run service (AI-727: split from runs.ts).
import {
  ACTIVE_RUN_STATUSES,
  compareRanks,
  WorkTrackerError,
  type Run,
  type RunHeartbeatResponse,
} from "@andy/contracts";
import { FAILURE_CAUSE_LABEL, needsYouReasonOf, flagForAndy } from "../needs-you-reason";
import { classifyFailure, PLATFORM_CAUSES } from "../failure-cause";
import { AUTO_FIX_STEPS, groupableBlocker } from "../platform-fixes";
import { rankBetween } from "../ranks";
import { DomainError, GitHubLimited } from "../errors";
import { afterFailure, deadlineAction, MAX_RUN_ATTEMPTS } from "../watchdog";
import {
  type LocalCaller,
  LEASE_LOST_ERROR,
  type LeaseOutcome,
  type WatchdogOutcome,
  sentBackLine,
  STARTABLE_STEPS,
  type StartableStep,
  log,
} from "./shared";
import { limitQueuedText } from "./queued";
import { handleOf } from "./result-checks";
import { RunCallbacks } from "./callbacks";

const isStartable = (step: string): step is StartableStep =>
  (STARTABLE_STEPS as readonly string[]).includes(step);

/** Heartbeats, lease and deadline checks, retries, and cancelling a ticket's runs. */
export abstract class RunWatchdog extends RunCallbacks {
  /** The ticket's runs queued or running (ADR-0163: a session's backward move waits for them). */
  async activeForTicket(projectId: string, ticketId: string): Promise<Run[]> {
    return (await this.runs.listActive(projectId)).filter((r) => r.ticketId === ticketId);
  }

  /**
   * Cancels the ticket's runs in flight (AI-15: Cancel and archive tickets): stops each one at
   * the executor, then marks it cancelled. Throws `cancel_failed` if the executor can't stop a
   * dispatched run, so the caller doesn't cancel the ticket around a run that keeps going. A run
   * that finished meanwhile is left as it is. Returns the runs it cancelled.
   */
  async cancelForTicket(projectId: string, ticketId: string): Promise<Run[]> {
    const active = await this.activeForTicket(projectId, ticketId);
    const cancelled: Run[] = [];
    for (const run of active) {
      const handle = handleOf(run);
      if (handle) {
        if (!this.executor) {
          throw new DomainError(
            "cancel_failed",
            `can't stop agent task ${run.id}: GitHub isn't connected`,
          );
        }
        try {
          await this.executor.cancel(handle);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log("ERROR", "run cancel failed", { runId: run.id, error: message });
          throw new DomainError("cancel_failed", `couldn't stop agent task ${run.id}: ${message}`);
        }
      }
      // A queued run without an executor handle is mid-dispatch: once it is cancelled here,
      // `start` can't record the dispatch and stops the executor run itself.
      try {
        cancelled.push(
          await this.runs.update(
            run.id,
            { status: "cancelled", endedAt: this.now().toISOString(), error: "ticket cancelled" },
            ACTIVE_RUN_STATUSES,
          ),
        );
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
      log("INFO", "run cancelled with its ticket", { runId: run.id, ticketId });
      await this.closeSpend(run);
    }
    return cancelled;
  }

  /**
   * A local runner's heartbeat (ADR-0089): renews the run's lease. A run Andy cancelled answers
   * `cancel: true` (the runner stops the agent); a run that ended any other way (lease lost,
   * deadline, report) is refused with `run_finished`, so a runner that slept can't carry on.
   */
  async heartbeat(runId: string, caller: LocalCaller): Promise<RunHeartbeatResponse> {
    const run = await this.requireCaller(runId, caller);
    if (run.status === "cancelled") return { cancel: true, leaseExpiresAt: null };
    if (!ACTIVE_RUN_STATUSES.includes(run.status) || !run.localRun) {
      throw new DomainError("run_finished", `run ${runId} is ${run.status}`);
    }
    const leaseExpiresAt = this.leaseEnd();
    try {
      await this.runs.update(
        run.id,
        {
          localRun: { ...run.localRun, leaseExpiresAt, heartbeatAt: this.now().toISOString() },
        },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      // It ended while we looked: a cancel says so, anything else refuses.
      const ended = await this.runs.get(run.id);
      if (ended?.status === "cancelled") return { cancel: true, leaseExpiresAt: null };
      throw new DomainError("run_finished", `run ${runId} is ${ended?.status ?? "gone"}`);
    }
    return { cancel: false, leaseExpiresAt };
  }

  /**
   * The lease check of a local run (ADR-0089), queued at the lease's end. Renewed since: the
   * next check is queued at the new end. Not renewed: the run fails as `lease_lost` and the
   * ticket goes to Needs-you; it is never retried (amends ADR-0055 for local runs), so a runner
   * that wakes later finds its run ended and publishes nothing.
   */
  async checkLease(runId: string): Promise<LeaseOutcome> {
    const run = await this.runs.get(runId);
    if (!run) {
      log("WARNING", "lease check for an unknown run", { runId });
      return "unknown";
    }
    if (!ACTIVE_RUN_STATUSES.includes(run.status) || !run.localRun) return "settled";
    if (Date.parse(run.localRun.leaseExpiresAt) > this.now().getTime()) {
      const queued = await this.scheduleLease(run);
      return queued === "duplicate" ? "early" : "renewed";
    }
    const at = this.now().toISOString();
    let ended: Run;
    try {
      ended = await this.runs.update(
        run.id,
        {
          status: "failed",
          startedAt: run.startedAt ?? at,
          endedAt: at,
          error: LEASE_LOST_ERROR,
          failure: classifyFailure({ step: run.step, error: LEASE_LOST_ERROR, lost: true }),
        },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      // A report or a cancel arrived while we looked: it wins.
      if (err instanceof WorkTrackerError && err.code === "conflict") return "settled";
      throw err;
    }
    log("WARNING", "local run lost its lease", {
      runId,
      runnerId: run.localRun.runnerId,
      leaseExpiresAt: run.localRun.leaseExpiresAt,
    });
    await this.closeSpend(run);
    await this.flagNeedsYou(
      ended,
      `Local agent task lost: your computer (local runner) went away (lease_lost, the ${ended.step} task). It isn't retried. Start it again once your computer is back, set the ticket's Runs on to GitHub Actions to run it on GitHub Actions, or take it over`,
      needsYouReasonOf(ended, "task_lost", "your computer (local runner) went away", this.now()),
    );
    await this.runEnded(ended);
    return "lost";
  }

  /**
   * The watchdog's one look at a run, at its deadline (§7.1). A run that already reported is
   * left alone. Otherwise the executor is asked once: a finished run is healed, anything else
   * is ended (and stopped if still going), then retried once or flagged Needs-you. Status
   * changes are conditional, so a late or replayed check is a no-op.
   */
  async checkDeadline(runId: string): Promise<WatchdogOutcome> {
    const run = await this.runs.get(runId);
    if (!run) {
      log("WARNING", "watchdog check for an unknown run", { runId });
      return "unknown";
    }
    if (!ACTIVE_RUN_STATUSES.includes(run.status)) {
      // AI-248: every dispatched run gets this check, so a reservation left open by a crash
      // between ending the run and closing its spend is closed here (kept in full, or released
      // if the run never started). Closing is idempotent.
      await this.closeSpend(run);
      return "settled";
    }
    if (run.deadline && Date.parse(run.deadline) > this.now().getTime()) {
      log("WARNING", "watchdog check before the deadline", { runId, deadline: run.deadline });
      return "early";
    }
    const handle = this.executor ? handleOf(run) : null;
    const status = handle ? (await this.executor!.status(handle)).status : null;
    // A local run has no executor to ask (ADR-0089): past its deadline, it failed.
    const action = run.localRun
      ? ({ kind: "end", status: "failed", cancel: false, error: "passed its deadline" } as const)
      : deadlineAction(status);
    if (action.kind === "end" && action.cancel && handle) {
      await this.executor!.cancel(handle).catch((e: unknown) =>
        log("ERROR", "watchdog couldn't cancel the run", { runId, error: String(e) }),
      );
    }

    const at = this.now().toISOString();
    const error =
      action.kind === "heal"
        ? "the report never arrived; status taken from GitHub Actions or your computer"
        : `the agent task ${action.error}`;
    let ended: Run;
    try {
      ended = await this.runs.update(
        run.id,
        {
          status: action.kind === "heal" ? "succeeded" : action.status,
          startedAt: run.startedAt ?? at,
          endedAt: at,
          error,
          failure:
            action.kind === "end"
              ? classifyFailure({
                  step: run.step,
                  error,
                  timedOut: action.error === "passed its deadline",
                })
              : null,
        },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      // The report arrived while we looked: it wins.
      if (err instanceof WorkTrackerError && err.code === "conflict") return "settled";
      throw err;
    }
    log("WARNING", "watchdog ended a run", { runId, executorStatus: status, error });
    await this.closeSpend(run);
    if (action.kind === "heal") {
      if (ended.ticketId) {
        await this.tracker.addComment(
          ended.projectId,
          ended.ticketId,
          `The ${ended.step} task finished, but its report never arrived (${run.id}).`,
          "system",
        );
      }
      await this.runEnded(ended);
      return "healed";
    }
    const outcome = await this.retryOrFlag(ended, action.error);
    await this.runEnded(ended);
    return outcome;
  }

  /**
   * After a run failed or was killed: one automatic retry, else Needs-you on the ticket. Never
   * throws: the run is already recorded as ended, so errors are logged for Andy.
   */
  protected async retryOrFlag(
    run: Run,
    reason: string,
    /** The executor said it failed before the agent ran (ADR-0177). */
    platformFailure = false,
  ): Promise<"retried" | "flagged" | "waiting"> {
    if (!run.ticketId) return "flagged";
    let why = `The ${run.step} task ${reason}`;
    // AI-654 (ADR-0237): a cloud build the platform failed waits on a platform fix ticket
    // instead of a retry that repeats the failure; null when none was filed: flagged below.
    // AI-669 (ADR-0241): a reported blocker groups there only when another ticket repeats it.
    // AI-952: every step's platform failure files one; reported blockers group on builds only.
    const toFix =
      (run.failure?.platform === true && AUTO_FIX_STEPS.has(run.step)) ||
      (run.step === "build" && groupableBlocker(run.failure));
    if (toFix && !run.localRun && this.platformFixer) {
      const fix = await this.platformFixer.failed(run);
      if (fix) {
        log("INFO", "run waits on a platform fix", { runId: run.id, fix });
        return "waiting";
      }
    }
    if (run.step === "plan") {
      // AI-769 (ADR-0285): a plan task from before the plan step was removed is never re-run.
      why += "; plan tasks were removed, so start the build instead";
    } else if (run.step === "plan-epic") {
      // AI-383: each drafting task counts against the epic's cap; Andy decides whether to retry.
      why += "; drafting tasks aren't retried";
    } else if (run.step === "integrate") {
      // AI-857: one integrator per epic's last merge; a retry would only repeat the same tests.
      why += "; integrator tasks aren't retried";
    } else if (run.step === "sync") {
      // No automatic retry (ADR-0083): the next move of main, or a run ending, queues another.
      why += "; update-from-main tasks aren't retried";
    } else if (run.step === "fix") {
      // No retry (ADR-0178): each fix task counts against the PR's cap of fix tasks.
      why += "; fix tasks aren't retried";
    } else if (run.localRun) {
      // ADR-0089: a local run that failed is never re-run on its own; Andy decides.
      why +=
        "; local agent tasks aren't retried. Start it again, set its Runs on to GitHub Actions, or take it over";
    } else if (run.failure?.platform && PLATFORM_CAUSES.has(run.failure.cause)) {
      // AI-656: an executor limit or sandbox block the executor reported repeats on a retry.
      why += "; it isn't retried, since the same refusal would repeat";
    } else if (afterFailure(run) === "retry") {
      try {
        const retry = await this.start(run.projectId, run.ticketId, run.step, run);
        log("INFO", "run retried", { runId: run.id, retryId: retry.id, reason });
        return "retried";
      } catch (err) {
        // AI-917: GitHub's limit clears itself: the retry waits in line for the reset, unflagged.
        if (err instanceof GitHubLimited && run.ticketId && isStartable(run.step)) {
          await this.retryAfterLimit(err.until);
          await this.queueStart(
            run.projectId,
            run.ticketId,
            run.step,
            "system",
            limitQueuedText(run.step, err.until),
          );
          log("INFO", "automatic retry waits for GitHub's limit", { runId: run.id });
          return "waiting";
        }
        const message = err instanceof Error ? err.message : String(err);
        log("ERROR", "automatic retry failed to start", { runId: run.id, error: message });
        why += `, and the retry couldn't start: ${message}`;
      }
    } else {
      why += ` on its retry (attempt ${run.attempt} of ${MAX_RUN_ATTEMPTS})`;
      // AI-654: a build whose checks failed twice goes back to refine with the failure, once.
      if (await this.sendBackToRefine(run)) return "waiting";
    }
    if (run.branch) why += `; its branch ${run.branch} is kept`;
    // ADR-0177: the ticket keeps the task's own reason, and whether the platform failed.
    const stored = needsYouReasonOf(
      run,
      platformFailure ? "platform_failed" : "task_failed",
      run.error ?? run.summary,
      this.now(),
    );
    // AI-653: an executor limit or sandbox block the executor reported is the platform's fault,
    // though the agent may have run; only `platformFailure` means it never did.
    const next = platformFailure
      ? "The platform failed before the agent ran: starting it again won't help until that is fixed"
      : run.failure?.platform
        ? `The platform is at fault (${FAILURE_CAUSE_LABEL[run.failure.cause].toLowerCase()}): starting it again won't help until that is fixed`
        : "Check the task log, then start it again";
    await this.flagNeedsYou(run, `${why} (${run.id}). ${next}`, stored);
    return "flagged";
  }

  /**
   * AI-654 (ADR-0237): a build whose checks failed on its retry goes back to Up next with the
   * failure as `sentBackReason`, so refine re-reads the ticket with it (narrow, split or fix the
   * criteria). Once per ticket: a second time, or when refine can't take it, the caller flags
   * Needs-you as before. True when it went back. Never throws.
   */
  protected async sendBackToRefine(run: Run): Promise<boolean> {
    if (run.step !== "build" || run.failure?.cause !== "checks_failed" || !run.ticketId) {
      return false;
    }
    try {
      const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
      if (!ticket || ticket.archived || ticket.stage !== "in_progress") return false;
      const earlier = (await this.runs.listForTicket(run.projectId, run.ticketId)).filter(
        (r) =>
          r.id !== run.id &&
          r.step === "build" &&
          r.failure?.cause === "checks_failed" &&
          r.attempt >= MAX_RUN_ATTEMPTS,
      );
      if (earlier.length > 0) return false;
      const ranks = (await this.tracker.listTickets(run.projectId, { stage: "backlog" }))
        .flatMap((t) => t.upNextRank ?? [])
        .sort(compareRanks);
      const reason = sentBackLine(run.failure.evidence);
      await this.tracker.updateTicket(
        run.projectId,
        run.ticketId,
        {
          fields: {
            upNextRank: rankBetween(ranks.at(-1) ?? null, null),
            upNextAt: this.now().toISOString(),
            sentBackReason: reason,
            needsAttention: false,
            needsYouReason: null,
          },
          stage: { to: "backlog", forced: false, reason: "Its build failed its checks twice" },
        },
        "system",
      );
      const project = await this.tracker.getProject(run.projectId);
      const branch = run.branch ? ` Its branch ${run.branch} is kept.` : "";
      const note = `The build failed its checks on both attempts (${run.id}): ${run.failure.evidence}. Back to Up next, so refine re-reads the ticket with the failure and narrows, splits or corrects it before the next build.${branch}`;
      if (project?.autoRefine && !project.paused) {
        await this.tracker.addComment(run.projectId, run.ticketId, note, "system");
      } else {
        await flagForAndy(
          this.tracker,
          ticket,
          "not_ready",
          `Needs you: ${note} Auto-refine is off in this project, so refine it with Claude here.`,
          this.now(),
        );
      }
      log("INFO", "build sent back to refine", { runId: run.id, ticket: ticket.key });
      return true;
    } catch (err) {
      log("ERROR", "couldn't send the build back to refine", {
        runId: run.id,
        error: String(err),
      });
      return false;
    }
  }
}
