import {
  checkCommandsOf,
  FIX_LIMITS,
  notFound,
  type Project,
  type Route,
  type Run,
  type Runner,
  type RunStep,
  type Ticket,
} from "@andy/contracts";
import { flagForAndy } from "../needs-you-reason";
import { blockingRun, editingRuns, runTouches } from "../dispatch-conflicts";
import { resolveExecutor, wantedExecutor } from "../executor";
import { PROVIDER_BILLING } from "../provider-billing";
import { buildCandidates, buildRoute } from "../builds";
import { planRequired, packagesNeeded } from "../plans";
import { DomainError } from "../errors";
import { skippedText, type EffectiveRouting, type ResolvedRoute } from "../route-resolver";
import { MAX_RUN_ATTEMPTS } from "../watchdog";
import { fixPrompt, type FailedCheck, type FixTarget } from "../ci-fix-runs";
import { isSyncBranch, syncPrompt, type SyncTarget } from "../sync-runs";
import { winsNightSlot, type NightSlot } from "../night-budget";
import { chooseRoute, routeAvailability } from "../route-fallback";
import {
  STARTABLE_STEPS,
  type StartableStep,
  STEP_LIMITS,
  SYNC_RUN_LIMITS,
  FIX_RUN_LIMITS,
  countsForDial,
  log,
  skippedNote,
  type RouteFallback,
  routeSkips,
} from "./shared";
import { buildGate, checkPlanPackages } from "./checks";
import { RunGates } from "./gates";

/** Starting refine, plan, build, sync and fix tasks: route, spend, claim and dispatch (AI-727). */
export abstract class RunStarts extends RunGates {
  /**
   * `retryOf`: the failed run this one retries (the watchdog's automatic retry). A build start
   * on a ticket that needs an approved plan (ADR-0050) starts a plan run instead and returns it.
   * `avoidOverlap` (the dispatcher's starts, ADR-0080): a build whose touches overlap an older
   * build in flight fails like a lost race, so concurrent dispatches can't start both.
   * `runner` (a local runner's claim, ADR-0089): the run is claimed by that runner instead of
   * dispatched to the cloud executor; without it, a ticket that resolves to `local` (or waits for
   * the runner) is refused, so a runner and the cloud executor never both take it.
   * `night` (the dispatcher's start of a night launch's story, M4.18): the run must also be among
   * the launch's first `maxRuns` agent tasks, so concurrent dispatches can't overshoot it.
   * Retries (`retryOf`, the watchdog's) carry no slot on purpose: each story's retries are bounded
   * by MAX_RUN_ATTEMPTS, and they count toward the launch's usage, so no new story starts after.
   * `byOwner` (`request`, Andy's start): the per-ticket refine, plan and build caps don't apply
   * (ADR-0191: caps bound automatic spend); the dials and spend caps still do.
   */
  async start(
    projectId: string,
    ticketId: string,
    step: string,
    retryOf?: Run,
    opts: {
      avoidOverlap?: boolean;
      runner?: Runner;
      night?: NightSlot;
      fallback?: RouteFallback;
      byOwner?: boolean;
    } = {},
  ): Promise<Run> {
    if (!STARTABLE_STEPS.includes(step as StartableStep)) {
      throw new DomainError("invalid_step", `can't start a ${step} task yet`, [
        `startable steps: ${STARTABLE_STEPS.join(", ")}`,
      ]);
    }
    let startable = step as StartableStep;
    if (!this.executor && !opts.runner) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is cancelled; reopen it first`);
    }
    // An automatic retry stays on the executor its run used (local runs are never retried).
    if (!retryOf) await this.checkRoute(ticket, project, opts.runner);
    const questions = await this.tracker.listQuestions({ ticketId, status: "answered" });
    let approved: Run | null = null;
    const capped = !opts.byOwner;
    if (startable === "refine") await this.checkRefinable(ticket, capped);
    else {
      if (!project.buildEnabled) {
        throw new DomainError("not_buildable", `builds are off for project ${project.key}`, [
          "Andy turns them on in /projects after the live sandbox proof (runbook agent-runs.md §9)",
        ]);
      }
      await this.checkBuildable(await this.withEpic(ticket), project, capped);
      const plan = await this.planStateOf(ticket, questions, project.planApproval);
      if (startable === "build") {
        // AI-386: a build that stopped for packages its plan didn't name gets a plan first,
        // whatever the policy, so Andy sees every package before it is installed.
        const needed = packagesNeeded(await this.runs.listForTicket(projectId, ticketId));
        const required = planRequired(project.planApproval, ticket) || needed.length > 0;
        const gate = buildGate(required, plan, ticket, retryOf);
        approved = gate.approved;
        startable = gate.step;
        if (startable === "build") checkPlanPackages(ticket, approved, !!opts.runner);
      }
      if (startable === "plan") await this.checkPlannable(ticket, plan, capped);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some((r) => r.ticketId === ticketId)) {
      throw new DomainError("run_limit", `${ticket.key} already has an agent task in flight`);
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
        [`limit: ${project.runsAtOnce}`, ...active.map((r) => `agent task ${r.id} (${r.status})`)],
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }

    const limits = STEP_LIMITS[startable];
    // AI-238: the step's route under the project's routing. A plan run is routed like the build
    // it plans (both `by_size` by default): the same model reads the same code.
    const resolved = await this.routeFor(
      startable === "refine" ? ticket : await this.withEpic(ticket),
      startable,
      // A retry that can't route is reported by retryOrFlag, with the failed run's reason.
      { quiet: !!retryOf, fallback: opts.fallback, local: !!opts.runner },
    );
    // ADR-0080: what the run may edit, and a build's ADR number (a retry keeps its run's).
    const touches = runTouches(ticket.touches, approved?.plan?.files);
    const reservedAdr =
      startable === "build"
        ? (retryOf?.reservedAdr ?? (await this.reserveAdr(projectId, repo)))
        : null;
    const prompt = await this.promptFor(
      startable,
      ticket,
      repo,
      questions,
      approved,
      reservedAdr,
      checkCommandsOf(project),
      // AI-673: an automatic retry's failed run, else the step's latest task if it failed (Andy's
      // start or the dispatcher's after a flag), so no start repeats a failure blind.
      retryOf ?? (await this.lastFailed(projectId, ticketId, startable)),
    );
    const baseBranch = await this.baseBranchFor(startable, projectId, ticket, retryOf, opts);
    const run = await this.runs.create({
      projectId,
      ticketId,
      step: startable,
      route: resolved.route,
      routeSkips: routeSkips(resolved),
      tier: startable === "refine" ? null : resolved.tier,
      deadline: new Date(this.now().getTime() + limits.timeoutMinutes * 60_000).toISOString(),
      prompt,
      maxTurns: limits.maxTurns,
      attempt: retryOf ? retryOf.attempt + 1 : 1,
      retryOf: retryOf?.id ?? null,
      planRunId: approved?.id ?? null,
      planPolicy: startable === "plan" ? project.planApproval : null,
      touches,
      reservedAdr,
      baseBranch,
      localRun: opts.runner
        ? {
            runnerId: opts.runner.id,
            leaseExpiresAt: this.leaseEnd(),
            heartbeatAt: null,
          }
        : null,
    });

    // Check again now that this run exists: two concurrent starts both pass the first check,
    // and both see each other here, so the oldest wins and the newer one fails (ADR-0079). The
    // same goes for one ticket: two runs under the dial must not build it twice.
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find((r) => r.ticketId === ticketId)?.id === run.id;
    // ADR-0080: the overlap check, repeated against the runs that got in first.
    const older = inProject.slice(
      0,
      Math.max(
        0,
        inProject.findIndex((r) => r.id === run.id),
      ),
    );
    const overlapped =
      opts.avoidOverlap === true &&
      run.step === "build" &&
      blockingRun({ id: ticketId, touches: run.touches }, editingRuns(older, this.now())) !== null;
    if (overlapped) {
      await this.fail(run.id, "another build touching the same files started at the same time");
      throw new DomainError("run_limit", `${ticket.key} overlaps a build that just started`);
    }
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`, [
        `dial: ${project.runsAtOnce}`,
        `global cap: ${cap}`,
      ]);
    }
    if (opts.night) {
      const ids = opts.night.ticketIds;
      const storyRuns = (
        await Promise.all(ids.map((id) => this.runs.listForTicket(projectId, id)))
      ).flat();
      if (!winsNightSlot(opts.night, storyRuns, run.id)) {
        await this.fail(run.id, "the night launch's max agent tasks was reached at the same time");
        throw new DomainError(
          "run_limit",
          `${ticket.key}: its night launch is at max agent tasks`,
          [
            `launch: ${opts.night.launch.id}`,
            `max agent tasks: ${opts.night.launch.budget.maxRuns}`,
          ],
        );
      }
    }

    const started = retryOf
      ? `Retrying the ${startable} task (attempt ${run.attempt} of ${MAX_RUN_ATTEMPTS})`
      : `Started a ${startable} task (${run.route.model})${skippedNote(resolved)}`;
    const budget = await this.reserveSpend(run);
    let dispatched: Run;
    try {
      dispatched = opts.runner
        ? await this.claimLocal(run, ticket, opts.runner, started)
        : await this.dispatchRun(run, ticket, repo, started, budget);
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
    if (startable === "build") await this.markInProgress(ticket);
    else if (ticket.needsAttention) await this.clearStaleFlag(ticket);
    return dispatched;
  }

  /**
   * A sync run on an open agent PR (AI-72, ADR-0083): the `SyncRuns` dispatcher checked the caps.
   * Counts against the global cap, not the project's dial; one run per ticket at a time; builds
   * must be on (it runs in the build sandbox). The oldest run wins a race, as for `start`.
   */
  async startSync(projectId: string, ticketId: string, target: SyncTarget): Promise<Run> {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (!project.buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${project.key}`);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    // AI-715: only an agent or session branch; the executor checks the same list.
    if (!isSyncBranch(target.branch)) {
      throw new DomainError(
        "invalid_field",
        `branch ${target.branch} can't take an update from main`,
      );
    }
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    if (everywhere.some((r) => r.projectId === projectId && r.ticketId === ticketId)) {
      throw new DomainError("run_limit", `${ticket.key} already has an agent task in flight`);
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const build = await this.routeFor(await this.withEpic(ticket), "sync");
    const prompt = syncPrompt(ticket, repo, target, checkCommandsOf(project));
    const run = await this.runs.create({
      projectId,
      ticketId,
      step: "sync",
      route: build.route,
      tier: build.tier,
      deadline: new Date(
        this.now().getTime() + SYNC_RUN_LIMITS.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt,
      maxTurns: SYNC_RUN_LIMITS.maxTurns,
      attempt: 1,
      retryOf: null,
      planRunId: null,
      planPolicy: null,
      syncRun: {
        ...target,
        outcome: null,
        pushedSha: null,
        conflictFiles: [],
        reason: null,
      },
    });
    const after = await this.inFlightEverywhere();
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      after.find((r) => r.projectId === projectId && r.ticketId === ticketId)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        ticket,
        repo,
        `Started an update-from-main task: merging main into PR #${target.number} (${run.route.model})${skippedNote(build)}`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * A fix run on an open agent PR whose required checks failed (AI-443, ADR-0178): the
   * `CiFixRuns` dispatcher checked the caps. Like `startSync`: the global cap, not the dial; one
   * run per ticket at a time; builds must be on. The oldest run wins a race.
   */
  async startFix(
    projectId: string,
    ticketId: string,
    target: FixTarget,
    failures: readonly FailedCheck[],
  ): Promise<Run> {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (!project.buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${project.key}`);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    if (everywhere.some((r) => r.projectId === projectId && r.ticketId === ticketId)) {
      throw new DomainError("run_limit", `${ticket.key} already has an agent task in flight`);
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const build = await this.routeFor(await this.withEpic(ticket), "fix");
    const checks = failures.slice(0, FIX_LIMITS.checks).map((f) => f.name);
    const run = await this.runs.create({
      projectId,
      ticketId,
      step: "fix",
      route: build.route,
      tier: build.tier,
      deadline: new Date(
        this.now().getTime() + FIX_RUN_LIMITS.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt: fixPrompt(ticket, repo, target, failures, checkCommandsOf(project)),
      maxTurns: FIX_RUN_LIMITS.maxTurns,
      attempt: 1,
      retryOf: null,
      planRunId: null,
      planPolicy: null,
      fixRun: { ...target, checks, outcome: null, pushedSha: null, reason: null },
    });
    const after = await this.inFlightEverywhere();
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      after.find((r) => r.projectId === projectId && r.ticketId === ticketId)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        ticket,
        repo,
        `Started a fix task: ${checks.join(", ")} failed on PR #${target.number} (${run.route.model})${skippedNote(build)}`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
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
    step: RunStep,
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
    step: RunStep,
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
}
