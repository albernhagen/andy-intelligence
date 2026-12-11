// Part of the run service (AI-727: split from runs.ts).
import {
  ADR_NUMBER_MAX,
  type Project,
  type Route,
  type Run,
  type Runner,
  type RoutedStep,
  type Ticket,
  type BaseBranch,
} from "@andy/contracts";
import { flagForAndy } from "../needs-you-reason";
import { buildBaseBranch } from "../night-branch";
import { highestAdrOnDefaultBranch } from "../adr-numbers";
import { resolveExecutor, wantedExecutor } from "../executor";
import { PROVIDER_BILLING } from "../provider-billing";
import { buildCandidates, buildRoute } from "../builds";
import { DomainError } from "../errors";
import { skippedText, type EffectiveRouting, type ResolvedRoute } from "../route-resolver";
import { chooseRoute, routeAvailability } from "../route-fallback";
import { type StartableStep, log, type RouteFallback } from "./shared";
import { RunServiceBase } from "./base";

/**
 * Choosing a run's route and base branch, and handing it to the cloud executor or a local
 * runner.
 */
export abstract class RunDispatch extends RunServiceBase {
  /**
   * A build's base branch (AI-122): its night launch's `epic/<KEY>` while that launch is active
   * and covers the story; else, in the `epic` merge mode, its epic's `epic/<KEY>` (AI-216); else
   * null (the default branch). A retry keeps its run's base, so one story's attempts never
   * straddle two branches, and is refused once what set it no longer does (its branch may be
   * merged or gone). The local runner can't build on one yet (ADR-0089
   * slice 6), so a local start is refused rather than built on the default branch.
   */
  protected async baseBranchFor(
    step: StartableStep,
    projectId: string,
    ticket: Ticket,
    retryOf: Run | undefined,
    opts: { runner?: Runner },
  ): Promise<BaseBranch | null> {
    if (step !== "build") return null;
    const ticketKey = ticket.key;
    const night = this.launches ? await buildBaseBranch(this.launches, projectId, ticketKey) : null;
    const current = night ?? (await this.epicMode?.baseBranch(projectId, ticket)) ?? null;
    if (retryOf?.baseBranch && retryOf.baseBranch !== current) {
      throw new DomainError(
        "not_buildable",
        `${ticketKey}'s night launch or epic mode no longer covers it, so its build isn't retried on ${retryOf.baseBranch}`,
        ["Start the build again by hand: it builds on the default branch."],
      );
    }
    const base = retryOf ? retryOf.baseBranch : current;
    if (base && opts.runner) {
      throw new DomainError(
        "not_buildable",
        `the local runner can't build on ${base} yet (ADR-0089 part 6)`,
      );
    }
    return base;
  }

  /**
   * The route `step` runs on for this ticket (pass it with its epic's overrides). With
   * `fallback` (a dispatched start, AI-261: M10.14) a route at its quota reserve or refused by
   * the spend gate is skipped; when that leaves none, `quota_reserve` or `spend_cap` is thrown
   * and the ticket isn't flagged: dispatch idles with that reason and tries again later. When no
   * route of its tier is usable for a routing reason the start is refused: unless `quiet`, the
   * ticket gets one comment naming each skipped route and is flagged Needs-you. Dispatch skips a
   * flagged ticket, so the comment isn't repeated; a start by hand after the fix runs it (a
   * build's start clears the flag).
   */
  protected async routeFor(
    ticket: Ticket,
    step: RoutedStep,
    opts: { quiet?: boolean; fallback?: RouteFallback; local?: boolean } = {},
  ): Promise<ResolvedRoute & { route: Route }> {
    const routing = await this.routingOf(ticket.projectId);
    const resolved: ResolvedRoute & { idle?: "quota_reserve" | "spend_cap" | null } = opts.fallback
      ? await this.fallbackRoute(ticket, step, routing, opts.fallback, !!opts.local)
      : buildRoute(ticket, routing, step);
    if (resolved.skipped.length > 0) {
      log("INFO", "routes skipped", {
        ticket: ticket.key,
        step,
        tier: resolved.tier,
        skipped: skippedText(resolved.skipped),
      });
    }
    if (resolved.route === null && resolved.idle) {
      throw new DomainError(
        resolved.idle,
        `${ticket.key}: no ${step} route with room in the ${resolved.tier} tier: ${skippedText(resolved.skipped)}`,
      );
    }
    if (resolved.route) return resolved;
    const reason = `no usable route for the ${resolved.tier} tier${resolved.skipped.length > 0 ? `: ${skippedText(resolved.skipped)}` : ""}`;
    if (!opts.quiet && !ticket.needsAttention) {
      await flagForAndy(
        this.tracker,
        ticket,
        "start_failed",
        `Couldn't start a ${step} task: ${reason}. Fix the routing (Settings) or the ticket's model pin, then start it again from the ticket: auto-build skips it while it needs you.`,
        this.now(),
      );
    }
    throw new DomainError(
      step === "refine" ? "not_refinable" : "not_buildable",
      `${ticket.key}: ${reason}`,
    );
  }

  /** `chooseRoute` over the step's routes with dispatch's quota levels and the spend gate. */
  protected async fallbackRoute(
    ticket: Ticket,
    step: RoutedStep,
    routing: EffectiveRouting,
    fallback: RouteFallback,
    local: boolean,
  ): Promise<ResolvedRoute & { idle: "quota_reserve" | "spend_cap" | null }> {
    const tier = buildRoute(ticket, routing, step).tier;
    const chosen = await chooseRoute(
      buildCandidates(ticket, routing, step),
      routeAvailability(fallback.levels, routing.providers, (route) =>
        this.spendRefusal(ticket.projectId, route, local),
      ),
    );
    if (!chosen.route && chosen.idle === "spend_cap" && this.spendGate && !local) {
      // AI-257: no run exists to refuse at `reserve`, so the stop notice is sent from here.
      await this.spendGate.alertStopped(
        ticket.projectId,
        ticket.id,
        chosen.skipped
          .map((s) => s.route)
          .filter((r) => PROVIDER_BILLING[r.provider] === "pay_per_use"),
      );
    }
    return chosen.route
      ? { route: chosen.route, tier, skipped: chosen.skipped, idle: null }
      : { route: null, tier, skipped: chosen.skipped, idle: chosen.idle };
  }

  /** Why the spend gate would refuse a paid task on `route` now, or null (AI-261: M10.14). */
  protected async spendRefusal(
    projectId: string,
    route: Route,
    local: boolean,
  ): Promise<string | null> {
    if (!this.spendGate) return "no paid agent task: no spend ledger is configured";
    if (local) return "no paid agent task: the local runner can't enforce a budget";
    return this.spendGate.refusal(projectId, route).catch((err: unknown) => {
      log("ERROR", "spend check failed", { projectId, error: String(err) });
      return "no paid agent task: the spend check failed";
    });
  }

  /**
   * Where a start may go (ADR-0089). A runner's claim takes only tickets that ask for `local` in
   * a project it serves; any other start goes to the cloud executor, so it is refused for a
   * ticket that resolves to `local` (the runner claims it) or waits for an away runner.
   */
  protected async checkRoute(ticket: Ticket, project: Project, runner?: Runner): Promise<void> {
    if (runner) {
      if (!runner.projectIds.includes(project.id)) {
        throw new DomainError(
          "forbidden",
          `local runner ${runner.id} doesn't serve ${project.key}`,
        );
      }
      if (wantedExecutor(ticket, project) !== "local") {
        throw new DomainError("runs_elsewhere", `${ticket.key} runs on GitHub Actions`);
      }
      return;
    }
    const resolved = resolveExecutor(ticket, project, await this.runnerPresent(project.id));
    if (resolved === "local") {
      throw new DomainError("runs_elsewhere", `${ticket.key} runs on the local runner`, [
        "your computer (local runner) claims it on its next poll; set its Runs on to GitHub Actions to run it there",
      ]);
    }
    if (resolved === "wait") {
      throw new DomainError("runs_elsewhere", `${ticket.key} waits for the local runner`, [
        "your computer (local runner) is away; set its Runs on to GitHub Actions to run it there",
      ]);
    }
  }

  /**
   * A run a local runner just claimed (ADR-0089): nothing is dispatched (the runner fetches its
   * context with the per-run token), the watchdog checks its deadline, and a lease check is
   * queued at the lease's end. It stays queued until the runner's first context call.
   */
  protected async claimLocal(
    run: Run,
    ticket: Ticket,
    runner: Runner,
    started: string,
  ): Promise<Run> {
    log("INFO", "run claimed by a local runner", {
      runId: run.id,
      ticket: ticket.key,
      runnerId: runner.id,
    });
    await this.scheduleWatchdog(run);
    await this.scheduleLease(run);
    await this.tracker
      .addComment(
        run.projectId,
        ticket.id,
        `${started} on the local runner "${runner.name}": ${run.id}`,
        "system",
      )
      .catch((e: unknown) =>
        log("ERROR", "run start comment not written", { runId: run.id, error: String(e) }),
      );
    return run;
  }

  /**
   * Ends a claimed run whose per-run token couldn't be issued: the runner never learns of it, so
   * it fails now instead of waiting for its lease. Logs, never throws.
   */
  async abandonClaim(run: Run, reason: string): Promise<void> {
    log("ERROR", "claimed run abandoned", { runId: run.id, reason });
    await this.fail(run.id, `the local runner's claim failed: ${reason}`);
    await this.closeSpend(run);
    await this.runEnded(run);
  }

  /** Hands a created run to the executor and records its handle and watchdog. */
  protected async dispatchRun(
    run: Run,
    ticket: Ticket | null,
    repo: string,
    started: string,
    budgetMicroUsd: number | null = null,
  ): Promise<Run> {
    const executor = this.executor;
    if (!executor)
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    let handle;
    try {
      handle = await executor.start({
        runId: run.id,
        projectRef: repo,
        ticketRef: ticket?.key ?? null,
        step: run.step,
        route: run.route,
        billingType: PROVIDER_BILLING[run.route.provider],
        budgetMicroUsd,
        instructions: run.prompt ?? "",
        callbackUrl: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("ERROR", "run dispatch failed", { runId: run.id, ticket: ticket?.key, error: message });
      await this.fail(run.id, `starting it failed: ${message}`);
      throw new DomainError("dispatch_failed", `couldn't start the agent task: ${message}`);
    }

    let dispatched: Run;
    try {
      dispatched = await this.runs.update(
        run.id,
        { executor: handle.executor, links: { executorRun: handle.url ?? undefined } },
        ["queued"],
      );
    } catch (err) {
      // The executor run exists but can't be matched to this Run: its callbacks would all be
      // refused. Stop it rather than leave it running unaccounted.
      const message = err instanceof Error ? err.message : String(err);
      log("ERROR", "dispatched run not recorded; cancelling it", {
        runId: run.id,
        externalId: handle.externalId,
        error: message,
      });
      await executor
        .cancel(handle)
        .catch((e: unknown) =>
          log("ERROR", "cancel after a failed record failed", { runId: run.id, error: String(e) }),
        );
      await this.fail(run.id, `started but not recorded: ${message}`);
      throw new DomainError("dispatch_failed", `couldn't record the agent task: ${message}`);
    }
    log("INFO", "run dispatched", {
      runId: run.id,
      ticket: ticket?.key ?? null,
      step: run.step,
      externalId: handle.externalId,
      attempt: run.attempt,
    });
    await this.scheduleWatchdog(dispatched);
    if (!ticket) return dispatched;
    // Best effort: the run is dispatched and recorded, so a failed comment mustn't read as a
    // failed start (a retry would then be flagged Needs-you while it runs).
    await this.tracker
      .addComment(run.projectId, ticket.id, `${started}: ${handle.url ?? run.id}`, "system")
      .catch((e: unknown) =>
        log("ERROR", "run start comment not written", { runId: run.id, error: String(e) }),
      );
    return dispatched;
  }

  /**
   * The next ADR number for a build run (ADR-0080), reserved atomically on the project's counter:
   * above the highest `NNNN-*.md` in the ADR folder on the default branch and every number
   * reserved before, sessions' holds included (`AdrNumbers`, AI-384). Null, never a guess, when the repo has no ADR files or they can't be listed.
   */
  protected async reserveAdr(projectId: string, repo: string): Promise<number | null> {
    if (!this.codeHost) return null;
    try {
      const highest = await highestAdrOnDefaultBranch(this.codeHost, repo);
      if (highest === null) return null;
      if (highest >= ADR_NUMBER_MAX) return null;
      const next = await this.tracker.reserveAdrNumber(projectId, highest);
      return next <= ADR_NUMBER_MAX ? next : null;
    } catch (err) {
      log("WARNING", "ADR number not reserved", { projectId, repo, error: String(err) });
      return null;
    }
  }
}
