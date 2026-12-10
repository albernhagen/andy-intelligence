// Part of the run service (AI-727: split from runs.ts).
import {
  checkCommandsOf,
  type PlanPackage,
  MICRO_USD_PER_USD,
  type BillingType,
  type VerifyTarget,
  type Run,
  type RunEvalCase,
} from "@andy/contracts";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor } from "../builds";
import { withTaskLimits } from "../task-limits";
import { DomainError } from "../errors";
import {
  helperAllowance,
  type RunContext,
  EDITING_STEPS,
  type LocalCaller,
  type RunCaller,
  isLocalCaller,
  log,
} from "./shared";
import { RunAgentTasks } from "./tasks";

/** What a running task asks for: its instructions (context) and its one-time push grant. */
export abstract class RunCallbacks extends RunAgentTasks {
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
    if (run.evalCase) {
      return this.evalContext(
        run,
        run.evalCase,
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
      // AI-729: the procedure and schema this control plane checks results against.
      procedureSha: this.procedureSha,
    };
  }

  /**
   * AI-700 (ADR-0245): an eval task's context. The case's ticket key and title stand in for a
   * stored ticket; a build's branch is named as usual but never pushed; a fix gets the case's PR
   * and red head. `eval` tells the executor to check out the case's commit and publish nothing.
   */
  private async evalContext(
    run: Run,
    c: RunEvalCase,
    prompt: string,
    maxTurns: number,
    billingType: BillingType,
    maxBudgetUsd: number | null,
  ): Promise<RunContext> {
    return {
      runId: run.id,
      step: run.step,
      model: run.route.model,
      maxTurns,
      prompt: withTaskLimits(prompt, maxTurns, run.step),
      ticket: { projectId: run.projectId, key: c.ticketKey, title: c.ticketTitle },
      branch: run.step === "refine" ? null : branchFor(c.ticketKey, run.id),
      sync:
        run.step === "fix" && c.pullRequest !== null
          ? { pullRequest: c.pullRequest, headSha: c.baseSha }
          : null,
      baseBranch: null,
      billingType,
      maxBudgetUsd,
      packages: [],
      verify: null,
      ...(EDITING_STEPS.has(run.step) ? { checks: await this.checksFor(run.projectId) } : {}),
      effort: run.route.effort ?? null,
      procedureSha: this.procedureSha,
      eval: {
        baseSha: c.baseSha,
        knownGoodSha: c.knownGoodSha,
        hiddenTests: c.hiddenTests,
        criteria: c.criteria,
        judgeModel: c.judgeModel,
      },
    };
  }

  /** The project's check commands (AI-670), read when the task starts; the default when unset. */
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
   * The publish step's one repo token per build run (ADR-0063): the caller must be the build
   * run's own executor run, in a repo of the run's project (ADR-0096), or the local runner that
   * claimed it (ADR-0089; its token is for the project's repo, never one it names), still in
   * flight. Read-then-write, so two calls racing in the same instant could both pass; both come
   * from the run's own executor.
   */
  async claimPushGrant(runId: string, caller: RunCaller): Promise<Run> {
    const run = await this.requireCaller(runId, caller);
    // AI-700 (ADR-0245): an eval task publishes nothing, so it never gets a push token.
    if (run.evalCase) {
      log("WARNING", "push token request for an eval task", { runId });
      throw new DomainError("forbidden", `run ${runId} is an eval task; eval tasks never push`);
    }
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
}
