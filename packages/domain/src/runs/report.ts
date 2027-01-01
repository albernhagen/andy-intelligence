// Part of the run service (AI-727: split from runs.ts).
import { applyIntegrateVerdict, integrateResult } from "../integrate";
import {
  ACTIVE_RUN_STATUSES,
  resultBlockers,
  TaskEvalGrade,
  weeklyReviewTypeOf,
  BuildOutput,
  PR_SYNC_EMPTY,
  RUN_SUMMARY_MAX,
  SYNC_LIMITS,
  type FixRunRecord,
  SYNC_STOP_OUTCOMES,
  WorkTrackerError,
  type Run,
  type SyncRunRecord,
} from "@andy/contracts";
import { fileHandOffs } from "./hand-offs";
import { settleUnrunChecks } from "./unrun-checks";
import { stopCancelledTask } from "./hand-cancel";
import { needsYouReasonOf } from "../needs-you-reason";
import { classifyFailure } from "../failure-cause";
import { fixAgainComment } from "../fix-no-push";
import { fixingSyncComment } from "./second-route";
import { neededNames, packagesWaitComment } from "../packages-prs";
import { isPlatformStop, platformStopComment, retriesOnItsOwn } from "../platform-stops";
import { syncStopNote } from "../conflict-source";
import { costRatesOf, runCost } from "../cost";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor, isPullRequestOf } from "../builds";
import { isProjectTaskStep } from "../project-tasks";
import { type RunCaller, type RunResult, NO_PULL_REQUEST_ERROR, log } from "./shared";
import {
  checkSync,
  checkFix,
  fixComment,
  publishedPr,
  toolingOf,
  syncComment,
  type BuildRecord,
} from "./result-checks";
import { RunRunnerWaits } from "./runner-wait";
import { scorerGradesOf } from "./scorer-sampling";
import { evalOutputProblem, refineReadyProblem } from "../task-eval-runs";
import { gradeReviewFindings } from "../task-eval-reviews";

/** Recording a run's result when it reports back, and what each step's result changes. */
export abstract class RunReports extends RunRunnerWaits {
  /**
   * Records the run's result once; a replayed or late report is a no-op ("duplicate"). The
   * summary goes on the ticket as a comment by `agent:<runId>`.
   */
  async report(
    runId: string,
    caller: RunCaller,
    result: RunResult,
  ): Promise<"recorded" | "duplicate"> {
    if (await this.isReplacedJob(runId, caller)) return "duplicate";
    const run = await this.requireCaller(runId, caller);
    if (!ACTIVE_RUN_STATUSES.includes(run.status)) {
      // A replay after a crash between ending the run and closing its spend closes it now.
      await this.closeSpend(run, result.usage ?? null);
      return "duplicate";
    }
    if (result.status === "cancelled") return this.recordCancelled(run, result.usage ?? null);
    if (run.evalCase) return this.reportEval(run, result);
    const at = this.now().toISOString();
    let status: "succeeded" | "failed" = result.status;
    let summary = result.summary ? result.summary.slice(0, RUN_SUMMARY_MAX) : null;
    // AI-652: the executor's reason wins over the agent's summary, which a build replaces with
    // its own structured summary (MEDI-12 showed "Moved the Go API…" for a refused change).
    let error: string | null = result.executorError?.trim() ? result.executorError.trim() : null;
    if (error) status = "failed";
    let asked = 0;
    let lateRefine = "";
    let built: BuildRecord | null = null;
    let synced: SyncRunRecord | null = null;
    let fixed: FixRunRecord | null = null;
    // The outcome is applied before the run is closed: the write is idempotent per run, so a
    // report replayed after a crash here finishes the job instead of duplicating it.
    if (run.step === "refine" && status === "succeeded") {
      const refined = await this.refineGate().apply(run, result.output, {
        searched: result.webSearches?.calls.some((c) => !c.refused) ?? false,
      });
      if ("error" in refined) {
        status = "failed";
        error = refined.error;
      } else {
        summary = refined.summary;
        asked = refined.asked;
        lateRefine = refined.notice ? `\n\n${refined.notice}` : "";
      }
    }
    // AI-134: stored as the owner-only routes store a submitted result; a rejected one fails.
    if (isProjectTaskStep(run.step) && status === "succeeded") {
      const applied = this.projectTasks
        ? await this.projectTasks.apply(run, result.output)
        : { error: "project-level agent tasks aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "project task result rejected", { runId: run.id, step: run.step, error });
      } else {
        summary = applied.summary.slice(0, RUN_SUMMARY_MAX);
      }
    }
    // AI-383: stored as a breakdown waiting for Andy, or the rejected result fails the run.
    if (run.step === "plan-epic" && status === "succeeded") {
      const applied = this.epicTasks
        ? await this.epicTasks.applyRun(run, result.output)
        : { error: "epic breakdowns aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "plan-epic result rejected", { runId: run.id, error });
      } else {
        summary = applied.summary.slice(0, RUN_SUMMARY_MAX);
      }
    }
    // AI-588: stored as the week's system review run, or the rejected result fails the run.
    if (weeklyReviewTypeOf(run.step) && status === "succeeded") {
      const applied = this.weeklyReviews
        ? await this.weeklyReviews.applyRun(run, result.output)
        : { error: "weekly reviews aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "weekly review result rejected", { runId: run.id, error });
      } else {
        summary = applied.summary.slice(0, RUN_SUMMARY_MAX);
      }
    }
    // AI-1117: stored as the week's Improve run and its fixes, or the rejected result fails the
    // run and the week (nothing is opened).
    if (run.step === "improve" && status === "succeeded") {
      const applied = await this.applyImproveResult(run, result);
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "improve result rejected", { runId: run.id, error });
      } else {
        summary = applied.summary.slice(0, RUN_SUMMARY_MAX);
      }
    } else if (run.step === "improve") {
      await this.improve?.ended(run, error ?? result.summary ?? "the task failed");
    }
    // AI-188: the verdict moves its tickets, or the rejected answer fails the run (none move).
    if (run.step === "verify" && status === "succeeded") {
      const applied = this.verifyResults
        ? await this.verifyResults.apply(run, result.output)
        : { error: "post-deploy checks aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "verify result rejected", { runId: run.id, error });
      } else {
        summary = applied.summary.slice(0, RUN_SUMMARY_MAX);
      }
    }
    // AI-857: the integrator's verdict becomes the summary (the epic's comment), or the rejected
    // result fails the run.
    if (run.step === "integrate" && status === "succeeded") {
      const checked = integrateResult(result.output);
      if ("error" in checked) {
        status = "failed";
        error = checked.error;
        log("WARNING", "integrate result rejected", { runId: run.id, error });
      } else {
        // AI-858: a pass closes the epic; a fail opens its bug tickets and holds it open.
        try {
          const { note } = await applyIntegrateVerdict(
            this.tracker,
            run,
            checked.output,
            this.now(),
          );
          summary = `${checked.summary.slice(0, RUN_SUMMARY_MAX - note.length)}${note}`;
        } catch (err) {
          status = "failed";
          error = `couldn't record the e2e verdict on the epic: ${String(err).slice(0, 300)}`;
          log("ERROR", "integrate verdict not applied", { runId: run.id, error });
        }
      }
    }
    // AI-1468: the finding goes on the ticket and moves it, or the rejected result fails the run.
    if (run.step === "live-check" && status === "succeeded") {
      const applied = await this.applyLiveCheckResult(run, result.output);
      if (applied.error) status = "failed";
      error = applied.error;
      summary = applied.summary?.slice(0, RUN_SUMMARY_MAX) ?? summary;
    }
    // AI-879: the verdict is kept on the run, or the rejected result fails it.
    const preview =
      run.step === "preview-check" && status === "succeeded"
        ? await this.previewVerdictOf(run, result.output)
        : null;
    if (preview && "error" in preview) {
      status = "failed";
      error = preview.error;
    } else if (preview) {
      summary = preview.summary.slice(0, RUN_SUMMARY_MAX);
    }
    if (run.step === "build") {
      built = await this.checkBuild(run, result);
      if (status === "succeeded" && built.error) {
        status = "failed";
        error = built.error;
      }
      if (built.summary) summary = built.summary;
    }
    if (run.step === "sync") {
      const checked = checkSync(run, result);
      synced = checked.record;
      if (status === "succeeded" && checked.error) {
        status = "failed";
        error = checked.error;
      }
      if (checked.summary) summary = checked.summary;
    }
    if (run.step === "fix") {
      const checked = checkFix(run, result);
      fixed = checked.record;
      if (status === "succeeded" && checked.error) {
        status = "failed";
        error = checked.error;
      }
      if (checked.summary) summary = checked.summary;
    }
    // AI-669 (ADR-0241): the blockers its result listed, read leniently whether or not the rest
    // of the result passed its check; stored on the run, and read first by the classifier.
    const blockers = resultBlockers(result.output);
    // AI-653 (ADR-0236): a failed task's cause by fixed rules, from the reasons as given (a build
    // replaces the summary with its own, so the report's words are read).
    const failure =
      status === "failed"
        ? classifyFailure({
            step: run.step,
            error,
            summary: result.summary,
            platformFailure: result.platformFailure === true,
            verification: built?.verification ?? [],
            outcome: synced?.outcome ?? fixed?.outcome ?? null,
            blockers,
            deniedEdits: result.deniedEdits ?? [],
          })
        : null;
    // AI-1391 (ADR-0708): why a fix pushed nothing: no change, or the publish step's reason.
    if (fixed) {
      const { executorError } = result;
      const end = { record: fixed, executorError, error, summary, failure };
      const noPush = await this.noPushFor(run, end, blockers.length > 0);
      if (noPush) fixed = { ...fixed, noPush };
    }
    // AI-1575 (ADR-0792): the agent rules file edits left out of the PR this task opened or pushed
    // to. Before the run is closed: stored once per task, so a replayed report adds nothing.
    const notesPr = status === "succeeded" ? publishedPr(built, synced, fixed) : null;
    if (notesPr) await this.agentFileNotes?.record(run, result.agentFileNotes ?? [], notesPr);
    const usage = result.usage ?? null;
    const billing = PROVIDER_BILLING[run.route.provider];
    const rates = costRatesOf(await this.modelCatalog());
    const modelVersion = result.model ?? run.modelVersion;
    const cost = runCost(modelVersion ?? run.route.model, billing, usage, result.costUsd, rates);
    let done: Run;
    try {
      done = await this.runs.update(
        run.id,
        {
          status,
          ...(error ? { error } : {}),
          failure,
          blockers,
          startedAt: run.startedAt ?? at,
          endedAt: at,
          summary,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          ...cost,
          modelVersion,
          usage,
          quotaDelta: result.quotaDelta ?? null,
          // AI-1195 (ADR-0530): where the checkout started, so the task can become an eval case.
          ...(result.startSha ? { startSha: result.startSha } : {}),
          // AI-1472: what a task with web search searched for; null: no log came back.
          ...(run.webSearchCap ? { webSearches: result.webSearches ?? null } : {}),
          // AI-1256 (ADR-0606): the grades of the scorers the task was given, read leniently.
          scorerGrades: scorerGradesOf(run, result.scorerGrades),
          ...(built
            ? {
                plan: built.plan,
                branch: built.branch,
                toolingFiles: built.toolingFiles,
                verification: built.verification,
                neededPackages: built.neededPackages,
                neededGoModules: built.neededGoModules,
                links: { ...run.links, pullRequest: built.pullRequest ?? undefined },
              }
            : {}),
          ...(synced ? { syncRun: synced, toolingFiles: toolingOf(result) } : {}),
          ...(fixed ? { fixRun: fixed, toolingFiles: toolingOf(result) } : {}),
          ...(preview && "verdict" in preview ? { previewVerdict: preview.verdict } : {}),
        },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") return "duplicate";
      throw err;
    }
    log(status === "succeeded" ? "INFO" : "WARNING", "run reported", {
      runId,
      status,
      questions: asked,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      costUsd: cost.costUsd,
    });
    await this.closeSpend(run, usage);
    // AI-989: a standing build's hand-off steps become follow-up tickets; after the run is
    // recorded, so a replayed report (returned above as a duplicate) never files them twice.
    const handOffs =
      built && status === "succeeded" ? await this.fileBuildHandOffs(done, built) : "";
    // AI-880: an accepted preview verdict shows as the PR's table and its own ticket comment.
    const shown = preview && "verdict" in preview ? preview.verdict : null;
    if (shown) await this.showPreviewVerdict(done, shown);
    // AI-1365: checks that failed after the merge get one fix task before Andy is flagged; null
    // when it started. Before the report's comment, which then says so.
    // AI-1394 (ADR-0674): the platform's own check run broke on a head's first try: no second
    // route and no flag; the fix sweep or the update tick runs it once more on its own.
    const onItsOwn =
      isPlatformStop(done) &&
      done.ticketId !== null &&
      retriesOnItsOwn(done, await this.runs.listForTicket(done.projectId, done.ticketId));
    const second =
      synced?.outcome === "checks_failed" && !onItsOwn
        ? await this.fixAfterSync(done, synced, result.output)
        : "";
    // AI-1391: a fix that pushed nothing gets its one retry before Andy is flagged.
    const fixAgain = !onItsOwn && (await this.fixAgain(done));
    // AI-1435: a build stopped for packages waits on the PR that adds them, unflagged.
    const packagesPr = status === "failed" ? (done.packagesRequest?.pullRequest ?? null) : null;
    const waits = packagesPr && (await this.packagesPrs?.hold(done)) ? packagesPr : null;
    if (done.ticketId && !shown) {
      const asks = asked > 0 ? `\n\nAsked ${asked} question(s): answer them in Needs you.` : "";
      const pr = built?.pullRequest ? `\n\nPull request: ${built.pullRequest}` : "";
      const tooling =
        built && built.toolingFiles.length > 0
          ? `\n\nChanges tooling or dependency files (review before running the branch locally): ${built.toolingFiles.join(", ")}`
          : "";
      const kept = status === "failed" && built?.branch ? `\n\nBranch kept: ${built.branch}` : "";
      const missing = built ? neededNames(built) : [];
      const needs =
        !waits && missing.length > 0
          ? `\n\nNeeds you: the build needs packages the repo doesn't have: ${missing.join(", ")}. ${packagesPr ? `PR #${packagesPr.number} was opened to add them, but this ticket couldn't wait on it: merge it if it is still open` : "Add them to the repo in a pull request of your own"}, then start the build again.`
          : "";
      const syncTooling =
        synced && done.toolingFiles.length > 0
          ? `\n\nThe merge changes tooling or dependency files (the merge check won't merge it on its own): ${done.toolingFiles.join(", ")}`
          : "";
      const fixTooling =
        fixed && done.toolingFiles.length > 0
          ? `\n\nThe fix changes tooling or dependency files (the merge check won't merge it on its own): ${done.toolingFiles.join(", ")}`
          : "";
      const body = waits
        ? packagesWaitComment(waits, summary)
        : onItsOwn
          ? `${platformStopComment(done, summary)}${synced ? syncTooling : fixTooling}`
          : synced
            ? `${second === null ? fixingSyncComment(synced, summary) : syncComment(done, synced, status, error, summary)}${syncTooling}`
            : fixed?.noPush && fixAgain
              ? fixAgainComment(fixed, fixed.noPush, summary)
              : fixed
                ? `${fixComment(done, fixed, status, { error, summary, mayFollowMain: await this.mayFollowMain(done) })}${fixTooling}`
                : status === "succeeded"
                  ? `${summary ?? "The agent task finished without a summary."}${asks}${lateRefine}${pr}${tooling}${handOffs}`
                  : `The ${done.step} task failed.${error ? ` ${error}` : ""}${summary ? `\n\n${summary}` : ""}${kept}${needs}`;
      await this.tracker.addComment(done.projectId, done.ticketId, body, `agent:${run.id}`);
    }
    // A reported failure gets the watchdog policy (one retry, then Needs-you); a refine result
    // the control plane rejected is flagged at once: retrying the same agent rarely fixes it.
    if (waits) {
      // Nothing to retry or flag: the ticket is in Ready behind the PR's ticket.
    } else if (synced && SYNC_STOP_OUTCOMES.includes(synced.outcome!)) {
      await this.stopSyncs(done, synced, onItsOwn ? null : second);
    } else if (fixAgain) {
      log("INFO", "fix pushed nothing; its PR is looked at again", { runId: done.id });
    } else if (result.status === "failed") {
      await this.retryOrFlag(done, "reported a failure", result.platformFailure === true);
    } else if (done.step === "sync" && status === "failed") {
      // AI-1365: a push refused because the branch moved runs once more on the new head.
      const again = await this.syncAgain(done);
      if (again !== null) await this.flagTicket(done, `${error ?? ""}${again}` || null);
    }
    // AI-881: a rejected verdict leaves the PR draft, as a reported failure does.
    else if (done.step === "preview-check" && status === "failed") {
      await this.retryOrFlag(done, "had its result rejected");
    }
    // A fix that didn't push leaves red checks on a head no fix runs on again: Andy's (ADR-0178).
    // AI-831: an answer pushes nothing on purpose; the fixer re-runs the reviews to read it.
    else if (
      done.step === "fix" &&
      !onItsOwn &&
      fixed?.pushedSha == null &&
      !(status === "succeeded" && fixed?.outcome === "answered")
    ) {
      // AI-1365: a fix after a stopped update from main flags with what both tries did.
      if (fixed?.afterSync) await this.flagFixAfterSync(done, error);
      else await this.flagTicket(done, error);
    } else if (done.step === "refine" && status === "failed") await this.flagFailedRefine(done);
    // AI-383: a rejected draft flags the epic, so Andy sees it was lost (the comment says why).
    else if (done.step === "plan-epic" && status === "failed") await this.flagTicket(done, error);
    else if ((done.step === "build" || done.step === "live-check") && status === "failed")
      await this.flagTicket(done, error);
    // After the retry, so a retry keeps the project's run slot.
    await this.runEnded(done);
    return "recorded";
  }

  /**
   * AI-700 (ADR-0245): an eval task's result. Recorded on the run like any task's (status,
   * cause, blockers, usage, cost), with its output checked only for its step's shape; no ticket,
   * comment, PR, retry or flag. Its eval run then moves on (`runEnded`).
   */
  private async reportEval(run: Run, result: RunResult): Promise<"recorded" | "duplicate"> {
    const at = this.now().toISOString();
    let status: "succeeded" | "failed" = result.status === "succeeded" ? "succeeded" : "failed";
    let error: string | null = result.executorError?.trim() ? result.executorError.trim() : null;
    if (error) status = "failed";
    if (status === "succeeded") {
      const problem = evalOutputProblem(run, result.output);
      if (problem) {
        status = "failed";
        error = `Its result was rejected: ${problem}.`;
      }
    }
    if (status === "succeeded" && run.step === "refine") {
      const notReady = refineReadyProblem(result.output);
      if (notReady) {
        status = "failed";
        error = notReady;
      }
    }
    // AI-701: the executor's graders; a grade that doesn't parse reads as none (the case fails).
    const graded = TaskEvalGrade.safeParse(result.evalGrade);
    // AI-1136: a review case's findings are graded here, against the case's expectations.
    const review = run.evalCase?.review ?? null;
    const evalGrade = graded.success ? graded.data : null;
    const findings =
      review && status === "succeeded" ? gradeReviewFindings(result.output, review.expect) : null;
    const blockers = resultBlockers(result.output);
    const failure =
      status === "failed"
        ? classifyFailure({
            step: run.step,
            error,
            summary: result.summary,
            platformFailure: result.platformFailure === true,
            blockers,
            deniedEdits: result.deniedEdits ?? [],
          })
        : null;
    const usage = result.usage ?? null;
    const rates = costRatesOf(await this.modelCatalog());
    const modelVersion = result.model ?? run.modelVersion;
    const cost = runCost(
      modelVersion ?? run.route.model,
      PROVIDER_BILLING[run.route.provider],
      usage,
      result.costUsd,
      rates,
    );
    let done: Run;
    try {
      done = await this.runs.update(
        run.id,
        {
          status,
          ...(error ? { error } : {}),
          failure,
          blockers,
          evalGrade: findings
            ? { checks: null, criteria: null, problem: null, ...evalGrade, findings }
            : evalGrade,
          startedAt: run.startedAt ?? at,
          endedAt: at,
          summary: result.summary ? result.summary.slice(0, RUN_SUMMARY_MAX) : null,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          ...cost,
          modelVersion,
          usage,
          quotaDelta: result.quotaDelta ?? null,
        },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") return "duplicate";
      throw err;
    }
    log(status === "succeeded" ? "INFO" : "WARNING", "eval task reported", {
      runId: run.id,
      caseId: run.evalCase?.caseId,
      status,
    });
    await this.runEnded(done);
    return "recorded";
  }

  /**
   * A run whose workflow run was cancelled (by hand in GitHub Actions, AI-1262): ended
   * `cancelled`, never retried, flagged or given a platform fix; a build's or live check's ticket goes to Ideas
   * (`stopCancelledTask`). A platform cancel already ended it, so its report is a duplicate.
   */
  protected async recordCancelled(
    run: Run,
    usage: RunResult["usage"] | null = null,
  ): Promise<"recorded" | "duplicate"> {
    const at = this.now().toISOString();
    try {
      await this.runs.update(
        run.id,
        { status: "cancelled", startedAt: run.startedAt ?? at, endedAt: at, error: "cancelled" },
        ACTIVE_RUN_STATUSES,
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") return "duplicate";
      throw err;
    }
    log("WARNING", "run reported cancelled", { runId: run.id });
    await this.closeSpend(run, usage);
    await stopCancelledTask(this.tracker, run);
    await this.runEnded(run);
    return "recorded";
  }

  /**
   * A rejected refine result leaves its Backlog ticket in Needs-you, so Andy sees it without
   * looking: the dispatcher doesn't retry it (each try spends quota).
   */
  protected async flagFailedRefine(run: Run): Promise<void> {
    if (!run.ticketId) return;
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    if (ticket?.stage !== "backlog") return;
    const needsYouReason = needsYouReasonOf(
      run,
      "task_failed",
      run.error ?? run.summary,
      this.now(),
    );
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );
  }

  /**
   * AI-989, AI-1557: files the build's hand-off steps and settles the checks it couldn't run;
   * logs and returns "" when that fails.
   */
  private async fileBuildHandOffs(run: Run, built: BuildRecord): Promise<string> {
    if (!run.ticketId || built.handOffs.length + built.unrunChecks.length === 0) return "";
    try {
      const source = await this.tracker.getTicket(run.projectId, run.ticketId);
      if (!source) return "";
      const { pullRequest, branch } = built;
      const build = { source, runId: run.id, pullRequest };
      const ci = { host: this.codeHost, reader: this.ciReader, repo: run.executor?.repo, branch };
      const at = this.now();
      const steps = await fileHandOffs(this.tracker, build, built.handOffs, at);
      return steps + (await settleUnrunChecks(this.tracker, build, built.unrunChecks, ci, at));
    } catch (err) {
      log("ERROR", "hand-off tickets not filed", { runId: run.id, error: String(err) });
      return "";
    }
  }

  /**
   * Checks a build run's report: the branch must be the run's own, the PR must be in the run's
   * repo (anything else is dropped and logged), and a success needs a valid BuildOutput and a PR.
   */
  protected async checkBuild(run: Run, result: RunResult): Promise<BuildRecord> {
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    const repo = run.executor?.repo ?? "";
    const expected = ticket ? branchFor(ticket.key, run.id) : null;
    const branch = result.branch && result.branch === expected ? result.branch : null;
    if (result.branch && !branch)
      log("WARNING", "build report names a foreign branch", { runId: run.id });
    const pullRequest =
      result.pullRequest && isPullRequestOf(repo, result.pullRequest) ? result.pullRequest : null;
    if (result.pullRequest && !pullRequest) {
      log("WARNING", "build report names a foreign pull request", { runId: run.id });
    }
    const parsed = BuildOutput.safeParse(result.output);
    const plan = parsed.success ? parsed.data.plan : null;
    const summary = parsed.success ? parsed.data.summary : null;
    let error: string | null = null;
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "result"}: ${i.message}`);
      if (result.status === "succeeded")
        log("WARNING", "build result rejected", { runId: run.id, issues });
      error = `Its result was rejected (${issues.join("; ")}).`;
    } else if (!pullRequest) {
      error = NO_PULL_REQUEST_ERROR;
    }
    const { neededPackages, neededGoModules } = parsed.success
      ? parsed.data
      : { neededPackages: [], neededGoModules: [] };
    const missing = neededNames({ neededPackages, neededGoModules });
    // AI-386: the build stopped for packages the repo lacks; that, not a missing PR, is why.
    // AI-1435: the packages PR adds them; when none opened, the reason goes with it to Andy.
    if (missing.length > 0) {
      const { pullRequest: packagesPr, note } = run.packagesRequest ?? {};
      const why = !packagesPr && note ? ` The platform couldn't add them: ${note}.` : "";
      error = `It stopped: it needs packages the repo doesn't have (${missing.join(", ")}).${why}`;
    }
    const toolingFiles = toolingOf(result);
    const verification = parsed.success ? parsed.data.verification : [];
    return {
      plan,
      branch,
      pullRequest,
      summary,
      error,
      toolingFiles,
      verification,
      neededPackages,
      neededGoModules,
      handOffs: parsed.success ? parsed.data.handOffs : [],
      unrunChecks: parsed.success ? parsed.data.unrunChecks : [],
    };
  }

  /**
   * A sync that stopped (conflict_unresolved, checks_failed): no sync starts on the PR head it
   * began from (`prSync.stoppedHeadSha` on the PR's build run) but one more after 24 hours, or once
   * main fixes its failed checks (ADR-0765), if it still conflicts (ADR-0280), and the ticket is flagged; the
   * comment with the reason and files is the run's report comment. Logs, never throws.
   */
  protected async stopSyncs(
    run: Run,
    synced: SyncRunRecord,
    /** AI-1365: null when a fix task started instead of a flag; else words the flag adds. */
    second: string | null = "",
  ): Promise<void> {
    try {
      // A session PR (AI-715) has no build run: its stop is read from this run's own record.
      const buildRun = synced.buildRunId ? await this.runs.get(synced.buildRunId) : null;
      if (buildRun?.step === "build" && buildRun.projectId === run.projectId) {
        await this.runs.update(
          buildRun.id,
          {
            prSync: {
              ...PR_SYNC_EMPTY,
              ...buildRun.prSync,
              pendingSince: null,
              waiting: null,
              stoppedHeadSha: synced.headSha,
              stoppedReason: (synced.reason ?? synced.outcome ?? "").slice(0, SYNC_LIMITS.reason),
            },
          },
          ["succeeded"],
        );
      }
      if (second !== null) await this.flagSyncStop(run, synced, second);
      log("WARNING", "sync stopped", { runId: run.id, outcome: synced.outcome });
    } catch (err) {
      log("ERROR", "sync stop not recorded", { runId: run.id, error: String(err) });
    }
  }

  /**
   * AI-715: a stopped update from main flags its ticket with `sync_stopped`, naming what stopped
   * it and the files.
   */
  protected async flagSyncStop(run: Run, synced: SyncRunRecord, also = ""): Promise<void> {
    if (!run.ticketId) return;
    await this.flagSyncNote(run, `${syncStopNote(synced)}${also}`);
  }

  /**
   * Flags the run's ticket Needs-you: a result the control plane rejected (retrying the same
   * agent rarely fixes it). `rejected`: why the result was rejected, kept on the ticket as its
   * Needs-you reason (ADR-0177).
   */
  protected async flagTicket(run: Run, rejected: string | null): Promise<void> {
    if (!run.ticketId) return;
    const needsYouReason = await this.withNoPush(
      run,
      needsYouReasonOf(run, "task_failed", rejected ?? run.error ?? run.summary, this.now()),
    );
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );
  }
}
