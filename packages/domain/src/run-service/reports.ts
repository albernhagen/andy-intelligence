import {
  ACTIVE_RUN_STATUSES,
  resultBlockers,
  weeklyReviewTypeOf,
  BuildOutput,
  PlanOutput,
  type PlanPackage,
  PR_SYNC_EMPTY,
  RUN_SUMMARY_MAX,
  SYNC_LIMITS,
  type FixRunRecord,
  SYNC_STOP_OUTCOMES,
  WorkTrackerError,
  type VerifyTarget,
  type Run,
  type SyncRunRecord,
} from "@andy/contracts";
import { needsYouReasonOf, systemReasonOf } from "../needs-you-reason";
import { classifyFailure } from "../failure-cause";
import { costRatesOf, runCost } from "../cost";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor, isPullRequestOf } from "../builds";
import { withTaskLimits } from "../task-limits";
import { renderPlan } from "../plans";
import { DomainError } from "../errors";
import { isProjectTaskStep } from "../project-tasks";
import {
  type RunContext,
  EDITING_STEPS,
  type LocalCaller,
  type RunCaller,
  isLocalCaller,
  type RunResult,
  NO_PULL_REQUEST_ERROR,
  log,
} from "./shared";
import {
  issuesOf,
  checkSync,
  checkFix,
  fixComment,
  toolingOf,
  syncComment,
  type BuildRecord,
} from "./checks";
import { RunRequests } from "./requests";

/** What a running task reads and reports: its context, its result and its push grant (AI-727). */
export abstract class RunReports extends RunRequests {
  /** The run's instructions. The first call marks it running. */
  async context(runId: string, caller: RunCaller): Promise<RunContext> {
    let run = await this.requireCaller(runId, caller);
    // AI-260: a pay_per_use run gets its instructions only with its reserved budget, checked
    // before it is marked running; no reservation, no agent.
    const billingType = PROVIDER_BILLING[run.route.provider];
    const maxBudgetUsd = billingType === "pay_per_use" ? await this.reservedBudgetUsd(run) : null;
    if (run.status === "queued") {
      run = await this.runs.update(
        run.id,
        { status: "running", startedAt: this.now().toISOString() },
        ["queued"],
      );
    } else if (run.status !== "running") {
      throw new DomainError("run_finished", `run ${runId} is ${run.status}`);
    }
    if (!run.prompt || !run.maxTurns)
      throw new DomainError("run_finished", `run ${runId} has no instructions`);
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    return {
      runId: run.id,
      step: run.step,
      model: run.route.model,
      maxTurns: run.maxTurns,
      // AI-674: the task sees its real turn cap and time limit.
      prompt: withTaskLimits(run.prompt, run.maxTurns, run.step),
      ticket: ticket ? { projectId: ticket.projectId, key: ticket.key, title: ticket.title } : null,
      branch:
        ticket && run.step === "build"
          ? branchFor(ticket.key, run.id)
          : run.step === "sync"
            ? (run.syncRun?.branch ?? null)
            : run.step === "fix"
              ? (run.fixRun?.branch ?? null)
              : null,
      // The open PR the run works on: a sync run's, or a fix run's (ADR-0178).
      sync:
        run.step === "sync" && run.syncRun
          ? { pullRequest: run.syncRun.number, headSha: run.syncRun.headSha }
          : run.step === "fix" && run.fixRun
            ? { pullRequest: run.fixRun.number, headSha: run.fixRun.headSha }
            : null,
      baseBranch: run.step === "build" ? run.baseBranch : null,
      billingType,
      maxBudgetUsd,
      packages: await this.packagesFor(run),
      verify: await this.verifyTargetOf(run),
      // AI-412, ADR-0167: the only hosts a draft-brief task may fetch.
      ...(run.step === "draft-brief" ? { fetchHosts: run.fetchHosts } : {}),
      // AI-670 (ADR-0240): what the executor runs itself before it pushes a sync or fix.
      ...(EDITING_STEPS.has(run.step) ? { checks: await this.checksFor(run.projectId) } : {}),
      // AI-675: the route's effort level, as Claude Code's --effort.
      effort: run.route.effort ?? null,
    };
  }

  /** A post-deploy check's deployed URL and commit (AI-188), from its deployment; null otherwise. */
  protected async verifyTargetOf(run: Run): Promise<VerifyTarget | null> {
    if (run.step !== "verify") return null;
    const target = this.verifyResults ? await this.verifyResults.target(run) : null;
    if (!target) {
      throw new DomainError("run_finished", `run ${run.id}'s deployment has no URL to verify`);
    }
    return target;
  }

  /**
   * AI-386: a build's packages, from the approved plan its prompt carries (ADR-0156); the
   * executor's trusted `deps` job installs them before the agent. Empty for other runs.
   */
  protected async packagesFor(run: Run): Promise<PlanPackage[]> {
    if (run.step !== "build" || !run.planRunId) return [];
    const plan = await this.runs.get(run.planRunId);
    if (plan?.projectId !== run.projectId || plan.planDecision?.decision !== "approved") return [];
    return plan.plan?.packages ?? [];
  }

  /**
   * Records the run's result once; a replayed or late report is a no-op ("duplicate"). The
   * summary goes on the ticket as a comment by `agent:<runId>`.
   */
  async report(
    runId: string,
    caller: RunCaller,
    result: RunResult,
  ): Promise<"recorded" | "duplicate"> {
    const run = await this.requireCaller(runId, caller);
    if (!ACTIVE_RUN_STATUSES.includes(run.status)) {
      // A replay after a crash between ending the run and closing its spend closes it now.
      await this.closeSpend(run, result.usage ?? null);
      return "duplicate";
    }
    if (result.status === "cancelled") return this.recordCancelled(run);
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
    let planned: PlanOutput | null = null;
    // The outcome is applied before the run is closed: the write is idempotent per run, so a
    // report replayed after a crash here finishes the job instead of duplicating it.
    if (run.step === "refine" && status === "succeeded") {
      const refined = await this.refineGate().apply(run, result.output);
      if ("error" in refined) {
        status = "failed";
        error = refined.error;
      } else {
        summary = refined.summary;
        asked = refined.asked;
        lateRefine = refined.notice ? `\n\n${refined.notice}` : "";
      }
    }
    if (run.step === "plan" && status === "succeeded") {
      const parsed = PlanOutput.safeParse(result.output);
      if (parsed.success) {
        planned = parsed.data;
        summary = renderPlan(parsed.data).slice(0, RUN_SUMMARY_MAX);
      } else {
        status = "failed";
        error = `Its result was rejected (${issuesOf(parsed.error)}); no plan was recorded.`;
        log("WARNING", "plan result rejected", { runId: run.id, error });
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
    // AI-483: stored as the milestone's review waiting for Andy, or the rejected result fails the run.
    if (run.step === "milestone-review" && status === "succeeded") {
      const applied = this.milestoneTasks
        ? await this.milestoneTasks.applyRun(run, result.output)
        : { error: "milestone reviews aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
        log("WARNING", "milestone-review result rejected", { runId: run.id, error });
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
    // AI-323: the day's summary is stored, or the rejected answer fails the run and the summary.
    if (run.step === "summarize" && status === "succeeded") {
      const applied = this.digestSummaries
        ? await this.digestSummaries.apply(run, result.output)
        : { error: "digest summaries aren't wired on this instance" };
      if ("error" in applied) {
        status = "failed";
        error = applied.error;
      } else {
        summary = applied.summary;
      }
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
          })
        : null;
    const usage = result.usage ?? null;
    const billing = PROVIDER_BILLING[run.route.provider];
    const rates = costRatesOf(await this.modelCatalog());
    const cost = runCost(run.route.model, billing, usage, result.costUsd, rates);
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
          usage,
          quotaDelta: result.quotaDelta ?? null,
          ...(planned ? { plan: planned.plan } : {}),
          ...(built
            ? {
                plan: built.plan,
                branch: built.branch,
                toolingFiles: built.toolingFiles,
                verification: built.verification,
                neededPackages: built.neededPackages,
                links: { ...run.links, pullRequest: built.pullRequest ?? undefined },
              }
            : {}),
          ...(synced ? { syncRun: synced, toolingFiles: toolingOf(result) } : {}),
          ...(fixed ? { fixRun: fixed, toolingFiles: toolingOf(result) } : {}),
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
    if (done.ticketId) {
      const asks = asked > 0 ? `\n\nAsked ${asked} question(s): answer them in Needs you.` : "";
      const pr = built?.pullRequest ? `\n\nPull request: ${built.pullRequest}` : "";
      const tooling =
        built && built.toolingFiles.length > 0
          ? `\n\nChanges tooling or dependency files (review before running the branch locally): ${built.toolingFiles.join(", ")}`
          : "";
      const kept = status === "failed" && built?.branch ? `\n\nBranch kept: ${built.branch}` : "";
      const needs =
        built && built.neededPackages.length > 0
          ? `\n\nNeeds you: the build needs packages its plan didn't name: ${built.neededPackages.join(", ")}. Start the build again: a new plan names them, and the build installs them once you approve it.`
          : "";
      const decide = planned
        ? "\n\nNeeds you: approve or reject this plan in the ticket's Activity (or MCP approve_plan / reject_plan). The build starts when you approve."
        : "";
      const syncTooling =
        synced && done.toolingFiles.length > 0
          ? `\n\nThe merge changes tooling or dependency files (the merge check won't merge it on its own): ${done.toolingFiles.join(", ")}`
          : "";
      const fixTooling =
        fixed && done.toolingFiles.length > 0
          ? `\n\nThe fix changes tooling or dependency files (the merge check won't merge it on its own): ${done.toolingFiles.join(", ")}`
          : "";
      const body = synced
        ? `${syncComment(done, synced, status, error, summary)}${syncTooling}`
        : fixed
          ? `${fixComment(done, fixed, status, error, summary)}${fixTooling}`
          : status === "succeeded"
            ? `${summary ?? "The agent task finished without a summary."}${asks}${lateRefine}${pr}${tooling}${decide}`
            : `The ${done.step} task failed.${error ? ` ${error}` : ""}${summary ? `\n\n${summary}` : ""}${kept}${needs}`;
      await this.tracker.addComment(done.projectId, done.ticketId, body, `agent:${run.id}`);
    }
    // A reported failure gets the watchdog policy (one retry, then Needs-you); a refine result
    // the control plane rejected is flagged at once: retrying the same agent rarely fixes it.
    if (synced && SYNC_STOP_OUTCOMES.includes(synced.outcome!)) await this.stopSyncs(done, synced);
    else if (result.status === "failed") {
      await this.retryOrFlag(done, "reported a failure", result.platformFailure === true);
    } else if (done.step === "sync" && status === "failed") await this.flagTicket(done, error);
    // A fix that didn't push leaves red checks on a head no fix runs on again: Andy's (ADR-0178).
    else if (done.step === "fix" && fixed?.pushedSha == null) await this.flagTicket(done, error);
    else if (done.step === "refine" && status === "failed") await this.flagFailedRefine(done);
    // AI-383: a rejected draft flags the epic, so Andy sees it was lost (the comment says why).
    else if (done.step === "plan-epic" && status === "failed") await this.flagTicket(done, error);
    else if (done.step === "build" && status === "failed") {
      await this.flagTicket(done, error);
      await this.stopForTheNight(done, `its build was rejected: ${error ?? "no reason recorded"}`);
    }
    // A plan waits for Andy (ADR-0050): the ticket is flagged and nothing starts. A rejected
    // plan result is flagged at once, like a rejected build.
    // ADR-0177: a rejected plan result keeps its reason; a plan waiting for approval has none.
    else if (done.step === "plan") {
      await this.flagTicket(done, status === "failed" ? error : undefined);
    }
    // After the retry, so a retry keeps the project's run slot.
    await this.runEnded(done);
    return "recorded";
  }

  /**
   * A run its executor stopped on its own (the local runner after a cancel): ended `cancelled`,
   * never retried or flagged. Usually the cancel already ended it and the report is a duplicate.
   */
  protected async recordCancelled(run: Run): Promise<"recorded" | "duplicate"> {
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
    await this.closeSpend(run);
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
   * The publish step's one repo token per build run (ADR-0063): the caller must be the build
   * run's own executor run, in a repo of the run's project (ADR-0096), or the local runner that
   * claimed it (ADR-0089; its token is for the project's repo, never one it names), still in
   * flight. Read-then-write, so two calls racing in the same instant could both pass; both come
   * from the run's own executor.
   */
  async claimPushGrant(runId: string, caller: RunCaller): Promise<Run> {
    const run = await this.requireCaller(runId, caller);
    if (run.step !== "build" && run.step !== "sync" && run.step !== "fix") {
      throw new DomainError(
        "forbidden",
        `run ${runId} is a ${run.step} run; only build, update-from-main and fix runs push`,
      );
    }
    if (run.status !== "running")
      throw new DomainError("run_finished", `run ${runId} is ${run.status}`);
    if (run.pushGrantedAt) {
      log("WARNING", "second push token request for a run", { runId });
      throw new DomainError("forbidden", `run ${runId} already got its push token`);
    }
    const granted = await this.runs.update(run.id, { pushGrantedAt: this.now().toISOString() }, [
      "running",
    ]);
    log("INFO", "push token granted", {
      runId,
      ...(isLocalCaller(caller) ? { runnerId: caller.runnerId } : { repo: caller.repo }),
    });
    return granted;
  }

  /**
   * A local runner's push grant (ADR-0089): `claimPushGrant`, then the repo the token is for,
   * the run's project repo (the claim named it to the runner). Local runs are build runs only
   * (sync stays on Actions, ADR-0094).
   */
  async claimLocalPushGrant(runId: string, caller: LocalCaller): Promise<{ repo: string }> {
    const claimed = await this.requireCaller(runId, caller);
    if (claimed.step !== "build") {
      throw new DomainError(
        "forbidden",
        `run ${runId} is a ${claimed.step} run; local runs push only builds`,
      );
    }
    // The repo first, so a project without one doesn't spend the run's one grant.
    const project = await this.tracker.getProject(claimed.projectId);
    const repo = project?.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `run ${runId}'s project has no repo`);
    await this.claimPushGrant(runId, caller);
    return { repo };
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
    const neededPackages = parsed.success ? parsed.data.neededPackages : [];
    // AI-386: the build stopped for packages its plan didn't name; that, not a missing PR, is why.
    if (neededPackages.length > 0) {
      error = `It stopped: it needs packages its plan didn't name (${neededPackages.join(", ")}).`;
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
    };
  }

  /**
   * A sync that stopped (conflict_unresolved, checks_failed): no sync starts on the PR head it
   * began from (`prSync.stoppedHeadSha` on the PR's build run), and the ticket is flagged; the
   * comment with the reason and files is the run's report comment. Logs, never throws.
   */
  protected async stopSyncs(run: Run, synced: SyncRunRecord): Promise<void> {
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
      await this.flagSyncStop(run, synced);
      log("WARNING", "sync stopped", { runId: run.id, outcome: synced.outcome });
    } catch (err) {
      log("ERROR", "sync stop not recorded", { runId: run.id, error: String(err) });
    }
  }

  /**
   * AI-715: a stopped update from main flags its ticket with `sync_stopped`, whose action opens
   * the PR (the conflict is settled on its branch), naming what stopped it and the files.
   */
  protected async flagSyncStop(run: Run, synced: SyncRunRecord): Promise<void> {
    if (!run.ticketId) return;
    const files = synced.conflictFiles;
    const named = files.length
      ? ` Files: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}.`
      : "";
    const why =
      synced.outcome === "checks_failed"
        ? "checks failed after merging main"
        : "a conflict it couldn't resolve";
    const said = synced.reason ? ` ${synced.reason}` : "";
    const note = `Update from main stopped on PR #${synced.number} (${why}).${said}${named}`;
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      {
        fields: {
          needsAttention: true,
          needsYouReason: systemReasonOf("sync_stopped", note, this.now(), run),
        },
      },
      "system",
    );
  }

  /**
   * Flags the run's ticket Needs-you: a build or plan result the control plane rejected (retrying
   * the same agent rarely fixes it), or a plan waiting for Andy's decision. `rejected`: why the
   * result was rejected, kept on the ticket as its Needs-you reason (ADR-0177).
   */
  protected async flagTicket(run: Run, rejected?: string | null): Promise<void> {
    if (!run.ticketId) return;
    const needsYouReason =
      rejected === undefined
        ? systemReasonOf("plan_review", "A plan waits for your approval.", this.now())
        : needsYouReasonOf(run, "task_failed", rejected ?? run.error ?? run.summary, this.now());
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );
  }
}
