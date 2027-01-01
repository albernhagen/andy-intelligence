// Part of the run service (AI-727: split from runs.ts).
import { ACTIVE_RUN_STATUSES, compareRanks, WorkTrackerError, type Run } from "@andy/contracts";
import { FAILURE_CAUSE_LABEL, needsYouReasonOf, flagForAndy } from "../needs-you-reason";
import { classifyFailure, isWorkflowsRefusal, PLATFORM_CAUSES } from "../failure-cause";
import { workflowsAcceptStep } from "../needs-you-held";
import { AUTO_FIX_STEPS, findsCause, groupableBlocker } from "../platform-fixes";
import { rankBetween } from "../ranks";
import { DomainError, GitHubLimited } from "../errors";
import { LiveCheckUnanswered } from "../live-check";
import { afterFailure, deadlineAction, MAX_RUN_ATTEMPTS, RUNNER_CHECK_MS } from "../watchdog";
import {
  type WatchdogOutcome,
  isProtectedRefusal,
  sendBackKind,
  STARTABLE_STEPS,
  type StartableStep,
  log,
} from "./shared";
import { limitQueuedText } from "./queued";
import { handleOf, replacedHandleOf } from "./result-checks";
import { RunSecondRoutes } from "./second-route";

const isStartable = (step: string): step is StartableStep =>
  (STARTABLE_STEPS as readonly string[]).includes(step);

/** Heartbeats, lease and deadline checks, retries, and cancelling a ticket's runs. */
export abstract class RunWatchdog extends RunSecondRoutes {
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
      const handle = handleOf(run) ?? replacedHandleOf(run);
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
      // AI-1568: the cancelled job's own report is a duplicate, so its lease is released here.
      await this.releaseLease(run);
    }
    return cancelled;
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
    const left = run.deadline ? Date.parse(run.deadline) - this.now().getTime() : 0;
    // AI-1495: a run dispatched again has a later deadline, with its own check.
    if (run.runnerRestart && left > RUNNER_CHECK_MS) return "settled";
    if (left > 0) {
      log("WARNING", "watchdog check before the deadline", { runId, deadline: run.deadline });
      return "early";
    }
    // AI-1495: a job the run let go of can't finish it, so it is stopped without being asked.
    const replaced = this.executor ? replacedHandleOf(run) : null;
    const current = this.executor ? handleOf(run) : null;
    const handle = current ?? replaced;
    const asked = current ? (await this.executor!.status(current)).status : null;
    const status = replaced ? "queued" : asked;
    const action = deadlineAction(status);
    if (action.kind === "end" && action.cancel && handle) {
      await this.executor!.cancel(handle).catch((e: unknown) =>
        log("ERROR", "watchdog couldn't cancel the run", { runId, error: String(e) }),
      );
    }

    const at = this.now().toISOString();
    const error =
      action.kind === "heal"
        ? "the report never arrived; status taken from GitHub Actions"
        : `the agent task ${action.error}`;
    const failure =
      action.kind === "end"
        ? classifyFailure({
            step: run.step,
            error,
            timedOut: action.error === "passed its deadline",
          })
        : null;
    // AI-1391: a fix task ended here pushed nothing. One cancelled (by hand, or at its deadline)
    // isn't tried again, unless it ran out of time on the fast model (AI-1507).
    const noPush =
      failure && run.fixRun
        ? await this.noPushFor(run, {
            record: run.fixRun,
            executorError: null,
            error,
            summary: null,
            failure,
          })
        : null;
    const mayRetry =
      action.kind === "end" && (action.status === "failed" || failure?.cause === "timeout");
    const retry = mayRetry && noPush?.retry === true;
    let ended: Run;
    try {
      ended = await this.runs.update(
        run.id,
        {
          status: action.kind === "heal" ? "succeeded" : action.status,
          startedAt: run.startedAt ?? at,
          endedAt: at,
          error,
          failure,
          ...(noPush && run.fixRun
            ? { fixRun: { ...run.fixRun, noPush: { ...noPush, retry } } }
            : {}),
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
    // AI-879: a preview check isn't retried: the PR's next preview deploy asks for another, up to
    // the head's cap. AI-881: its PR is held as draft until a check passes, so one that ended
    // without a verdict flags Needs-you.
    if (run.step === "preview-check") return this.flagFailedPreviewCheck(run, reason);
    let why = `The ${run.step} task ${reason}`;
    // AI-1365: what a second route did, kept on the ticket's reason too.
    let second = "";
    // AI-654 (ADR-0237): a cloud build the platform failed waits on a platform fix ticket
    // instead of a retry that repeats the failure; null when none was filed: flagged below.
    // AI-669 (ADR-0241): a reported blocker groups there only when another ticket repeats it.
    // AI-952: every step's platform failure files one; reported blockers group on builds only.
    // AI-871: a refine or build that failed with no known cause on its retry files a ticket to
    // find the cause, instead of sitting in Needs-you.
    const toFix =
      (run.failure?.platform === true && AUTO_FIX_STEPS.has(run.step)) ||
      (run.step === "build" && groupableBlocker(run.failure)) ||
      findsCause(run, afterFailure(run) === "flag");
    if (toFix && this.platformFixer) {
      const fix = await this.platformFixer.failed(run);
      if (fix) {
        log("INFO", "run waits on a platform fix", { runId: run.id, fix });
        return "waiting";
      }
    }
    // AI-874: a protected path is the ticket's scope, so a retry repeats it: back to Up next at
    // once, once per ticket; the second refusal falls through to Needs-you with that reason.
    if (isProtectedRefusal(run) && (await this.sendBackToRefine(run))) return "waiting";
    if (run.step === "plan") {
      // AI-769 (ADR-0285): a plan task from before the plan step was removed is never re-run.
      why += "; plan tasks were removed, so start the build instead";
    } else if (run.step === "plan-epic") {
      // AI-383: each drafting task counts against the epic's cap; Andy decides whether to retry.
      why += "; drafting tasks aren't retried";
    } else if (run.step === "integrate") {
      // AI-857 (ADR-0352): the integrator runs once per epic; Andy reads why on the epic.
      why += "; integrator tasks aren't retried";
    } else if (run.step === "sync") {
      // No automatic retry (ADR-0083): the next move of main, or a run ending, queues another.
      // AI-1365: but a push refused because the branch moved runs once more on the new head.
      const again = await this.syncAgain(run);
      if (again === null) return "retried";
      second = again;
      // AI-1496: one refused for the workflows permission is tried again a day later.
      why += again || (isWorkflowsRefusal(run) ? "" : "; update-from-main tasks aren't retried");
    } else if (run.step === "fix") {
      // AI-1391 (ADR-0708): one more on the head when a retry can cure it, within the PR's cap.
      if (await this.fixAgain(run)) return "retried";
      why += "; no more fix tasks start on this commit on their own";
    } else if (
      isWorkflowsRefusal(run) ||
      (run.failure?.platform && PLATFORM_CAUSES.has(run.failure.cause))
    ) {
      // AI-656: an executor limit or sandbox block the executor reported repeats on a retry.
      // AI-1496: so does a push refused until Andy accepts the App's workflows permission.
      why += "; it isn't retried, since the same refusal would repeat";
    } else if (afterFailure(run) === "retry" && !isProtectedRefusal(run)) {
      // AI-1468: a live check starts as its ticket's build would.
      const step = run.step === "live-check" ? "build" : run.step;
      try {
        const retry = await this.start(run.projectId, run.ticketId, step, run);
        log("INFO", "run retried", { runId: run.id, retryId: retry.id, reason });
        return "retried";
      } catch (err) {
        // AI-917: GitHub's limit clears itself: the retry waits in line for the reset, unflagged.
        if (err instanceof GitHubLimited && run.ticketId && isStartable(step)) {
          await this.retryAfterLimit(err.until);
          await this.queueStart(
            run.projectId,
            run.ticketId,
            step,
            "system",
            limitQueuedText(step, err),
          );
          log("INFO", "automatic retry waits for GitHub's limit", { runId: run.id });
          return "waiting";
        }
        if (err instanceof LiveCheckUnanswered) return "waiting";
        const message = err instanceof Error ? err.message : String(err);
        log("ERROR", "automatic retry failed to start", { runId: run.id, error: message });
        why += `, and the retry couldn't start: ${message}`;
      }
    } else {
      why += isProtectedRefusal(run)
        ? `: ${run.failure?.evidence ?? "a protected path"}`
        : ` on its retry (attempt ${run.attempt} of ${MAX_RUN_ATTEMPTS})`;
      // AI-654: a build whose checks failed twice goes back to refine with the failure, once.
      if (await this.sendBackToRefine(run)) return "waiting";
    }
    if (run.branch) why += `; its branch ${run.branch} is kept`;
    // ADR-0177: the ticket keeps the task's own reason, and whether the platform failed.
    const stored = await this.withNoPush(
      run,
      needsYouReasonOf(
        run,
        platformFailure ? "platform_failed" : "task_failed",
        second ? `${run.error ?? ""}${second}` : (run.error ?? run.summary),
        this.now(),
      ),
    );
    // AI-653: an executor limit or sandbox block the executor reported is the platform's fault,
    // though the agent may have run; only `platformFailure` means it never did.
    const next = platformFailure
      ? "The platform failed before the agent ran: starting it again won't help until that is fixed"
      : isWorkflowsRefusal(run)
        ? workflowsAcceptStep(run.step)
        : run.failure?.platform
          ? `The platform is at fault (${FAILURE_CAUSE_LABEL[run.failure.cause].toLowerCase()}): starting it again won't help until that is fixed`
          : run.step === "fix"
            ? "Check the task log, then finish the fix on the PR"
            : "Check the task log, then start it again";
    await this.flagNeedsYou(run, `${why} (${run.id}). ${next}`, stored);
    return "flagged";
  }

  /**
   * AI-881: a preview check that ended without a verdict leaves its PR draft, which the merge
   * queue skips, so the ticket is flagged Needs-you. Only for the head the ticket still asks to
   * check (a newer head has its own check) and when nothing else flagged it first.
   */
  protected async flagFailedPreviewCheck(run: Run, reason: string): Promise<"flagged" | "waiting"> {
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    if (!ticket || ticket.needsAttention) return "waiting";
    if (!run.previewCheck || ticket.previewCheck?.gitSha !== run.previewCheck.gitSha) {
      return "waiting";
    }
    const stored = needsYouReasonOf(run, "task_failed", run.error ?? run.summary, this.now());
    const why = `The preview-check task ${reason} (${run.id}). PR #${run.previewCheck.pr} stays draft until a preview check passes: re-run the PR's preview deploy or push again`;
    await this.flagNeedsYou(run, why, stored);
    return "flagged";
  }

  /**
   * AI-654 (ADR-0237): a build whose checks failed on its retry goes back to Up next with the
   * failure as `sentBackReason`, so refine re-reads the ticket with it (narrow, split or fix the
   * criteria). Once per ticket: a second time, or when refine can't take it, the caller flags
   * Needs-you as before. True when it went back. Never throws.
   */
  protected async sendBackToRefine(run: Run): Promise<boolean> {
    const kind = sendBackKind(run);
    if (!kind || !run.ticketId || !run.failure) return false;
    const evidence = run.failure.evidence;
    try {
      const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
      if (!ticket || ticket.archived || ticket.stage !== "in_progress") return false;
      const earlier = (await this.runs.listForTicket(run.projectId, run.ticketId)).filter(
        (r) => r.id !== run.id && kind.repeats(r),
      );
      if (earlier.length > 0) return false;
      const ranks = (await this.tracker.listTickets(run.projectId, { stage: "backlog" }))
        .flatMap((t) => t.upNextRank ?? [])
        .sort(compareRanks);
      await this.tracker.updateTicket(
        run.projectId,
        run.ticketId,
        {
          fields: {
            upNextRank: rankBetween(ranks.at(-1) ?? null, null),
            upNextAt: this.now().toISOString(),
            sentBackReason: kind.reason(evidence),
            needsAttention: false,
            needsYouReason: null,
          },
          stage: {
            to: "backlog",
            forced: false,
            reason: kind.stageReason,
          },
        },
        "system",
      );
      const project = await this.tracker.getProject(run.projectId);
      const branch = run.branch ? ` Its branch ${run.branch} is kept.` : "";
      const note = `${kind.note(run.id, evidence)}${branch}`;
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
