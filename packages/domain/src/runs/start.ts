// Part of the run service (AI-727: split from runs.ts).
import {
  checkCommandsOf,
  JUDGE_MODEL_ID,
  PLAN_REASON_MAX,
  FIX_LIMITS,
  WorkTrackerError,
  notFound,
  type EventActor,
  type Run,
  type Runner,
  type Project,
  type TaskEvalCase,
} from "@andy/contracts";
import { PROVIDER_BILLING } from "../provider-billing";
import { evalTicket } from "../task-eval-runs";
import { systemReasonOf } from "../needs-you-reason";
import { blockingRun, editingRuns, runTouches } from "../dispatch-conflicts";
import { planRequired, packagesNeeded } from "../plans";
import { DomainError } from "../errors";
import { requireCan } from "../permissions";
import { MAX_RUN_ATTEMPTS } from "../watchdog";
import { fixPrompt, type FailedCheck, type FixTarget } from "../ci-fix-runs";
import { isSyncBranch, syncPrompt, type SyncTarget } from "../sync-runs";
import { winsNightSlot, type NightSlot } from "../night-budget";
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
import { buildGate, checkPlanPackages } from "./result-checks";
import { RunTicketChecks } from "./ticket-checks";

/** Starting refine, plan, build, sync and fix runs on a ticket, and Andy's plan decision. */
export abstract class RunStarts extends RunTicketChecks {
  /**
   * A run the owner asks for (UI, API, MCP): owner-only (`start_run`, AI-19), then `start`. The
   * dispatchers, the watchdog's retry and an approved plan call `start` directly: those are the
   * rules starting runs, not a request.
   */
  async request(
    projectId: string,
    ticketId: string,
    step: string,
    actor: EventActor,
  ): Promise<Run> {
    requireCan(actor, "start_run", projectId);
    // Andy's own start: the per-ticket run caps bound automatic spend only (ADR-0191, AI-656),
    // so a Needs-you box's restart after a cap runs instead of failing the same way.
    return this.start(projectId, ticketId, step, undefined, { byOwner: true });
  }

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
   * AI-700 (ADR-0245): one eval case's agent task, on the case's project: the step's own prompt
   * builder, route (with its effort), limits, sandbox and checks, on a ticket that lives only in
   * the case. The executor checks out the case's commit and publishes nothing. Subscription
   * routes on the cloud executor only: no money is spent (Andy, Dec 9). Inside the global cap and,
   * for build and refine, the project's dial; never retried.
   */
  async startEvalCase(evalRunId: string, c: TaskEvalCase, project: Project): Promise<Run> {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    if (c.step !== "refine" && !project.buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${project.key}`);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const ticket = evalTicket(c, project, this.now());
    const chosen = await this.routeFor(ticket, c.step, { quiet: true });
    if (chosen.route.harness !== "claude-code") {
      throw new DomainError(
        "not_buildable",
        `its ${c.step} route uses ${chosen.route.harness}; task evals run on Claude Code only`,
      );
    }
    if (PROVIDER_BILLING[chosen.route.provider] !== "subscription") {
      throw new DomainError(
        "not_buildable",
        `its ${c.step} route (${chosen.route.provider}) bills per use; task evals run on the subscription only`,
      );
    }
    const checks = checkCommandsOf(project);
    const limits = c.step === "fix" ? FIX_RUN_LIMITS : STEP_LIMITS[c.step];
    const fix = c.fix;
    const prompt = fix
      ? fixPrompt(
          ticket,
          repo,
          {
            buildRunId: "",
            pullRequest: "",
            number: fix.pullRequest,
            branch: fix.branch,
            headSha: c.baseSha,
          },
          fix.failedChecks.map((f) => ({ name: f.name, log: f.log || null })),
          checks,
        )
      : await this.promptFor(c.step as StartableStep, ticket, repo, [], null, null, checks);
    const cap = await this.globalCapFor(project.id);
    const everywhere = await this.inFlightEverywhere();
    const counts = c.step !== "fix";
    if (
      counts &&
      everywhere.filter((r) => r.projectId === project.id).filter(countsForDial).length >=
        project.runsAtOnce
    ) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const run = await this.runs.create({
      projectId: project.id,
      ticketId: null,
      step: c.step,
      route: chosen.route,
      tier: chosen.tier,
      deadline: new Date(this.now().getTime() + limits.timeoutMinutes * 60_000).toISOString(),
      prompt,
      maxTurns: limits.maxTurns,
      evalCase: {
        evalRunId,
        caseId: c.id,
        baseSha: c.baseSha,
        ticketKey: c.ticket.key,
        ticketTitle: c.ticket.title,
        pullRequest: fix?.pullRequest ?? null,
        branch: fix?.branch ?? null,
        // AI-701: the graders' inputs. The judge runs on the project's cheap tier, on the
        // subscription and Claude Code only; with none, the case can't pass its judged criteria.
        knownGoodSha: c.step === "refine" ? null : c.knownGoodSha,
        hiddenTests: c.step === "refine" ? [] : c.hiddenTests,
        criteria:
          c.step === "build"
            ? c.ticket.acceptanceCriteria
            : c.step === "refine"
              ? (c.expect?.acceptanceCriteria ?? [])
              : [],
        judgeModel: c.step === "fix" ? null : await this.judgeModelFor(project.id),
      },
    });
    const after = await this.inFlightEverywhere();
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      (!counts ||
        after
          .filter((r) => r.projectId === project.id)
          .filter(countsForDial)
          .slice(0, project.runsAtOnce)
          .some((r) => r.id === run.id));
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    return this.dispatchRun(run, null, repo, `Started an eval task (${run.route.model})`);
  }

  /** AI-701: the eval judge's model, the project's first cheap-tier subscription route on Claude Code. */
  private async judgeModelFor(projectId: string): Promise<string | null> {
    const routing = await this.routingOf(projectId);
    const route = routing.tiers.cheap.find(
      (r) =>
        r.harness === "claude-code" &&
        PROVIDER_BILLING[r.provider] === "subscription" &&
        JUDGE_MODEL_ID.test(r.model),
    );
    return route?.model ?? null;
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
   * Andy's decision on a plan run (ADR-0050). Owner-only (`decide_plan`, AI-19): agents and the
   * system are refused. Only the ticket's latest plan run, once
   * succeeded and undecided, can be decided; a stale plan can be rejected but not approved.
   * Approving clears the flag and starts the build with the plan in its prompt; if the build
   * can't start now (a run in flight, builds off), the approval stands and the build starts
   * later (the dispatcher, or Andy's next start). Rejecting needs a reason, keeps the ticket
   * flagged and starts nothing: the next plan run, started by Andy, sees the reason.
   */
  async decidePlan(
    projectId: string,
    ticketId: string,
    runId: string,
    input: { decision: "approved" | "rejected"; reason?: string | null },
    decider: { actor: EventActor; email: string },
  ): Promise<{ run: Run; build: Run | null; buildError: string | null }> {
    requireCan(decider.actor, "decide_plan", projectId);
    const reason = input.reason?.trim() || null;
    if (input.decision === "rejected" && !reason) {
      throw new DomainError("plan_not_decidable", "a rejection needs a reason", [
        "the next plan task sees it",
      ]);
    }
    if (reason && reason.length > PLAN_REASON_MAX) {
      throw new DomainError(
        "plan_not_decidable",
        `the reason is over ${PLAN_REASON_MAX} characters`,
      );
    }
    const ticket = await this.requireTicket(projectId, ticketId);
    const run = await this.runs.get(runId);
    if (!run || run.projectId !== projectId || run.ticketId !== ticketId || run.step !== "plan") {
      throw notFound("plan task", runId);
    }
    const questions = await this.tracker.listQuestions({ ticketId, status: "answered" });
    const state = await this.planStateOf(ticket, questions);
    const latest = state.kind === "none" ? null : state.run;
    if (latest?.id !== run.id) {
      throw new DomainError("plan_not_decidable", `run ${runId} isn't ${ticket.key}'s latest plan`);
    }
    if (state.kind === "approved" || state.kind === "rejected") {
      throw new DomainError("plan_not_decidable", `this plan was already ${state.kind}`);
    }
    if (state.kind === "planning") {
      throw new DomainError("plan_not_decidable", "the plan task hasn't finished");
    }
    if (state.kind === "stale" && input.decision === "approved") {
      throw new DomainError("plan_not_decidable", "this plan is stale: start a new plan task", [
        "the ticket or the project's plan approval changed since it was planned, or the plan is over 72 hours old",
      ]);
    }
    let decided: Run;
    try {
      // Write-once in the store: of two racing decisions (a double click, UI and MCP), one wins.
      decided = await this.runs.update(
        run.id,
        {
          planDecision: {
            decision: input.decision,
            reason,
            by: decider.email,
            at: this.now().toISOString(),
          },
        },
        ["succeeded"],
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw new DomainError("plan_not_decidable", "this plan was already decided");
      }
      throw err;
    }
    log("INFO", "plan decided", { runId, ticket: ticket.key, decision: input.decision });
    const approved = input.decision === "approved";
    // Rejecting keeps the ticket flagged. Approving leaves the flag as it is: the build's start
    // clears it (markInProgress), so a build that can't start yet stays in Needs-you.
    if (!approved) {
      await this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf(
              "plan_rejected",
              reason ? `Plan rejected: ${reason}` : "Plan rejected.",
              this.now(),
            ),
          },
        },
        decider.actor,
      );
    }
    await this.tracker.addComment(
      projectId,
      ticketId,
      approved
        ? `Plan approved (${run.id})${reason ? `: ${reason}` : "."}`
        : `Plan rejected (${run.id}): ${reason}`,
      decider.actor,
    );
    if (!approved) return { run: decided, build: null, buildError: null };
    try {
      return {
        run: decided,
        build: await this.start(projectId, ticketId, "build"),
        buildError: null,
      };
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      log("WARNING", "build not started after plan approval", { runId, error: err.message });
      await this.tracker.addComment(
        projectId,
        ticketId,
        `Needs you: the plan is approved, but the build didn't start yet: ${err.message}. Start it from the ticket when the project is free (auto-build starts it on its own once the flag is cleared).`,
        "system",
      );
      return { run: decided, build: null, buildError: err.message };
    }
  }
}
