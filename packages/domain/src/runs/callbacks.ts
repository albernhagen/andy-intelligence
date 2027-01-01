// Part of the run service (AI-727: split from runs.ts).
import {
  checkCommandsOf,
  MICRO_USD_PER_USD,
  SCORER_TASKS_DAILY_CAP,
  type BillingType,
  type RunPackagesRequest,
  type VerifyTarget,
  type Run,
  type RunEvalCase,
  type RunStep,
  type ScorerSampling,
} from "@andy/contracts";
import { modelIdFor } from "../model-catalog";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor } from "../builds";
import { webSearchCapFor, withWebSearch } from "../web-search";
import { withTaskLimits } from "../task-limits";
import { DomainError } from "../errors";
import { helperAllowance, type RunContext, EDITING_STEPS, type RunCaller, log } from "./shared";
import { RunPreviewChecks } from "./preview-checks";
import { decideScorerSampling, hadScorers, scorerSampleRateOf } from "./scorer-sampling";
import { redactTokens } from "../private-text";

/**
 * Ended runs one scorer cap read returns, and the reads one start may make (ADR-0191). A cut read
 * splits its window in half; still cut when the reads run out counts as the cap reached.
 */
const SCORER_CAP_READ_MAX = 200;
const SCORER_CAP_READS = 8;
const DAY_MS = 24 * 3_600_000;

/** The steps whose executor gets one repo token to push (ADR-0063; AI-1189 adds `improve`). */
const PUSH_STEPS: readonly RunStep[] = ["build", "sync", "fix", "improve"];

/**
 * The ticket as the run context names it. The executor writes this title into commit messages and
 * PR titles on a public repo, so tokens are redacted here (AI-1555), where every writer gets it.
 */
const publishedTicket = (projectId: string, key: string, title: string) => ({
  projectId,
  key,
  title: redactTokens(title),
});

/** What a running task asks for: its instructions (context) and its one-time push grant. */
export abstract class RunCallbacks extends RunPreviewChecks {
  /** The run's instructions. The first call marks it running. */
  async context(runId: string, caller: RunCaller): Promise<RunContext> {
    let run = await this.requireCaller(runId, caller);
    // AI-260: a pay_per_use run gets its instructions only with its reserved budget, checked
    // before it is marked running; no reservation, no agent.
    const billingType = PROVIDER_BILLING[run.route.provider];
    const maxBudgetUsd = billingType === "pay_per_use" ? await this.reservedBudgetUsd(run) : null;
    // AI-1420: a repeated read gets the version the task started on, though the catalog moved.
    const model = run.modelVersion ?? modelIdFor(await this.modelCatalog(), run.route.model);
    if (run.status === "queued") {
      // AI-1256 (ADR-0606): the task starts now, so its sampling decision is made now, once.
      const scorerSampling = run.evalCase ? null : await this.scorerSamplingFor(run);
      // AI-1472: also decided once, so a type changed later never turns the web on.
      const webSearchCap = await this.webSearchCapOf(run);
      run = await this.runs.update(
        run.id,
        {
          status: "running",
          startedAt: this.now().toISOString(),
          scorerSampling,
          webSearchCap,
          modelVersion: model,
        },
        ["queued"],
      );
    } else if (run.status !== "running") {
      throw new DomainError("run_finished", `run ${runId} is ${run.status}`);
    }
    if (!run.prompt || !run.maxTurns)
      throw new DomainError("run_finished", `run ${runId} has no instructions`);
    if (run.evalCase) {
      return this.evalContext(
        run,
        run.evalCase,
        model,
        run.prompt,
        run.maxTurns,
        billingType,
        maxBudgetUsd,
      );
    }
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    return {
      runId: run.id,
      step: run.step,
      model,
      maxTurns: run.maxTurns,
      // AI-674: the task sees its real turn cap and time limit; AI-1472: and its web search cap.
      prompt: withTaskLimits(
        withWebSearch(run.prompt, run.webSearchCap, run.step),
        run.maxTurns,
        run.step,
      ),
      ticket: ticket ? publishedTicket(ticket.projectId, ticket.key, ticket.title) : null,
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
      billingType,
      maxBudgetUsd,
      verify: await this.verifyTargetOf(run),
      // AI-879: the preview a preview-check task opens.
      previewCheck: run.step === "preview-check" ? run.previewCheck : null,
      // AI-670 (ADR-0240): what the executor runs itself before it pushes a sync or fix.
      ...(EDITING_STEPS.has(run.step) ? { checks: await this.checksFor(run.projectId) } : {}),
      // AI-1307: the command the integrator runs, which the executor checks again (R-AI-857).
      ...(run.step === "integrate" ? { e2eCommand: await this.e2eCommandFor(run) } : {}),
      // AI-1472 (ADR-0743): only a task with a cap gets a searching profile.
      ...(run.webSearchCap ? { webSearchCap: run.webSearchCap } : {}),
      // AI-675: the route's effort level, as Claude Code's --effort.
      effort: run.route.effort ?? null,
      // AI-729: the procedure and schema this control plane checks results against.
      procedureSha: this.procedureSha,
      // AI-1256: whether the task was sampled and the scorers its executor runs.
      scorers: run.scorerSampling,
      // AI-1257: the cheap-tier model the executor's scorers run on; read only when there are any.
      scorerModel: hadScorers(run) ? await this.judgeModelFor(run.projectId) : null,
    };
  }

  /** AI-1472: an eval task never searches: its verdict must not depend on today's web. */
  private async webSearchCapOf(run: Run): Promise<number | null> {
    if (run.evalCase || !run.ticketId) return null;
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    return ticket ? webSearchCapFor(run.step, ticket.type) : null;
  }

  /**
   * AI-1256 (ADR-0606): whether a starting task is sampled, from its project's sample rate, and
   * its step's scorers unless the scorer cap is reached. A capped decision is logged. Never
   * throws: a failed project read samples nothing, so grading can't stop a task from starting.
   */
  private async scorerSamplingFor(run: Run): Promise<ScorerSampling> {
    const project = await this.tracker.getProject(run.projectId).catch((err: unknown) => {
      log("ERROR", "scorer sampling read failed", { runId: run.id, error: String(err) });
      return null;
    });
    const decision = await decideScorerSampling({
      step: run.step,
      rate: project ? scorerSampleRateOf(project) : 0,
      random: this.random,
      scoredToday: () => this.scoredToday(run),
    });
    if (decision.capped) {
      log("WARNING", "scorer cap stopped grading", { runId: run.id, projectId: run.projectId });
    }
    return decision;
  }

  /**
   * The project's other tasks given scorers in the last 24 hours; null when it can't tell. A read
   * cut at `SCORER_CAP_READ_MAX` is split into two half windows (the store has no paging), so a
   * busy project is still counted; enough scored runs already seen settle it early.
   */
  private async scoredToday(run: Run): Promise<number | null> {
    const now = this.now().getTime();
    const scored = new Set<string>();
    const note = (runs: Run[]) => {
      for (const r of runs) if (r.id !== run.id && hadScorers(r)) scored.add(r.id);
    };
    let reads = 0;
    /** Counts the window's scored runs into `scored`; false when it couldn't read all of it. */
    const countWindow = async (from: number, to: number): Promise<boolean> => {
      if (scored.size >= SCORER_TASKS_DAILY_CAP) return true;
      if (reads >= SCORER_CAP_READS) return false;
      reads++;
      const ended = await this.runs.listEndedBetween(
        run.projectId,
        new Date(from).toISOString(),
        new Date(to).toISOString(),
        SCORER_CAP_READ_MAX,
      );
      note(ended.runs);
      if (ended.complete || scored.size >= SCORER_TASKS_DAILY_CAP) return true;
      if (to - from < 2) return false;
      const mid = from + Math.floor((to - from) / 2);
      return (await countWindow(from, mid)) && (await countWindow(mid, to));
    };
    try {
      const [counted, active] = await Promise.all([
        countWindow(now - DAY_MS, now),
        this.runs.listActive(run.projectId),
      ]);
      note(active);
      return counted || scored.size >= SCORER_TASKS_DAILY_CAP ? scored.size : null;
    } catch (err) {
      log("ERROR", "scorer cap read failed", { runId: run.id, error: String(err) });
      return null;
    }
  }

  /**
   * AI-700 (ADR-0245): an eval task's context. The case's ticket key and title stand in for a
   * stored ticket; a build's branch is named as usual but never pushed; a fix gets the case's PR
   * and red head. `eval` tells the executor to check out the case's commit and publish nothing.
   */
  private async evalContext(
    run: Run,
    c: RunEvalCase,
    model: string,
    prompt: string,
    maxTurns: number,
    billingType: BillingType,
    maxBudgetUsd: number | null,
  ): Promise<RunContext> {
    return {
      runId: run.id,
      step: run.step,
      model,
      maxTurns,
      prompt: withTaskLimits(prompt, maxTurns, run.step),
      ticket: publishedTicket(run.projectId, c.ticketKey, c.ticketTitle),
      // Read-only refine and review (AI-1136) tasks have no branch.
      branch:
        run.step === "refine" || run.step === "review" ? null : branchFor(c.ticketKey, run.id),
      sync:
        run.step === "fix" && c.pullRequest !== null
          ? { pullRequest: c.pullRequest, headSha: c.baseSha }
          : null,
      billingType,
      maxBudgetUsd,
      verify: null,
      // AI-1154: the case's own checks when it names them, so the graders run what the agent ran.
      ...(EDITING_STEPS.has(run.step)
        ? { checks: c.checks ?? (await this.checksFor(run.projectId)) }
        : {}),
      effort: run.route.effort ?? null,
      // AI-883 (ADR-0389): a branch run's task reads its step's procedure and result schema at
      // the branch tip; the executor's profile, scripts and checks stay at its own commit.
      procedureSha: c.procedureSha ?? this.procedureSha,
      eval: {
        baseSha: c.baseSha,
        knownGoodSha: c.knownGoodSha,
        hiddenTests: c.hiddenTests,
        criteria: c.criteria,
        judgeModel: c.judgeModel,
        // AI-1136: the review agent whose procedure and result schema the executor reads.
        reviewAgent: c.review?.agent ?? null,
      },
    };
  }

  /** The project's check commands (AI-670), read when the task starts; the default when unset. */
  /**
   * AI-1307: the project's e2e command for its integrate task, read now. A project that cleared
   * it since the task started has nothing to run: the task is refused rather than started.
   */
  private async e2eCommandFor(run: Run): Promise<string> {
    const project = await this.tracker.getProject(run.projectId);
    const command = project?.e2eCommand ?? "";
    if (!command) {
      throw new DomainError("run_finished", `run ${run.id}: the project has no e2e command now`);
    }
    return command;
  }

  protected async checksFor(projectId: string): Promise<string[]> {
    const project = await this.tracker.getProject(projectId);
    return checkCommandsOf(project ?? {});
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

  /** How the run's route is billed; null for an unknown run. */
  async billingOf(runId: string): Promise<BillingType | null> {
    const run = await this.runs.get(runId);
    return run ? PROVIDER_BILLING[run.route.provider] : null;
  }

  /**
   * The agent's budget in USD: the run's reservation less its helper calls' allowance, so the
   * whole run stays within what was reserved. `spend_cap` when there is no reservation or it
   * leaves the agent nothing (the run must never start).
   */
  protected async reservedBudgetUsd(run: Run): Promise<number> {
    const micro = this.spendGate ? await this.spendGate.reservedFor(run.id) : null;
    const agent = micro === null ? 0 : micro - helperAllowance(run.step);
    if (agent <= 0) {
      log("ERROR", "paid run asked for its context without a usable reservation", {
        runId: run.id,
        reservedMicroUsd: micro,
      });
      throw new DomainError("spend_cap", `run ${run.id} has no usable spend reservation`);
    }
    return agent / MICRO_USD_PER_USD;
  }

  /**
   * AI-1435 (ADR-0706): the packages a stopped build named, resolved by its executor's trusted
   * job, or why they weren't. Opens their PR. The caller must be the build's own executor run,
   * still in flight; a repeat answers what the first call did. True when the PR is open.
   */
  async requestPackages(
    runId: string,
    caller: RunCaller,
    request: RunPackagesRequest,
  ): Promise<boolean> {
    const run = await this.requireCaller(runId, caller);
    if (run.step !== "build" || run.evalCase) {
      throw new DomainError("forbidden", `run ${runId} isn't a build that can ask for packages`);
    }
    if (run.status !== "running") {
      throw new DomainError("run_finished", `run ${runId} is ${run.status}`);
    }
    const done = await this.packagesPrs?.requested(run, caller.repo, request);
    return !!done?.pullRequest;
  }

  /**
   * The publish step's one repo token per build run (ADR-0063): the caller must be the build
   * run's own executor run, in a repo of the run's project (ADR-0096), still in flight.
   * Read-then-write, so two calls racing in the same instant could both pass; both come from the
   * run's own executor.
   */
  async claimPushGrant(runId: string, caller: RunCaller): Promise<Run> {
    const run = await this.requireCaller(runId, caller);
    // AI-700 (ADR-0245): an eval task publishes nothing, so it never gets a push token.
    if (run.evalCase) {
      log("WARNING", "push token request for an eval task", { runId });
      throw new DomainError("forbidden", `run ${runId} is an eval task; eval tasks never push`);
    }
    // AI-1189 (ADR-0535): an Improve task pushes its fixes' `improve/<runId>/<n>` branches.
    if (!PUSH_STEPS.includes(run.step)) {
      throw new DomainError(
        "forbidden",
        `run ${runId} is a ${run.step} run; only build, update-from-main, fix and Improve runs push`,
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
      repo: caller.repo,
    });
    return granted;
  }
}
