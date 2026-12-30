// Part of the run service (AI-727: split from runs.ts).
import {
  JUDGE_MODEL_ID,
  FIX_LIMITS,
  notFound,
  type EventActor,
  type Run,
  type Project,
  type Route,
  type TaskEvalCase,
  type Ticket,
} from "@andy/contracts";
import { modelIdFor } from "../model-catalog";
import { PROVIDER_BILLING } from "../provider-billing";
import { evalTicket } from "../task-eval-runs";
import { REVIEW_EVAL_LIMITS, REVIEW_EVAL_ROUTE, reviewEvalPrompt } from "../task-eval-reviews";
import { blockingRun, editingRuns, runTouches } from "../dispatch-conflicts";
import { BuildsOff, DomainError, SlotFull } from "../errors";
import { requireCan } from "../permissions";
import { MAX_RUN_ATTEMPTS } from "../watchdog";
import { fixPrompt, type FixTarget } from "../fix-prompt";
import { mayAnswer, type FailedCheck, type ReviewFindings } from "../review-comments";
import { clearMergeHold } from "../merge-hold-flags";
import { isSyncBranch, syncPrompt, type SyncTarget } from "../sync-runs";
import {
  STARTABLE_STEPS,
  type StartableStep,
  STEP_LIMITS,
  SYNC_RUN_LIMITS,
  FIX_RUN_LIMITS,
  tryOf,
  countsForDial,
  skippedNote,
  type RouteFallback,
  routeSkips,
  listedBefore,
  log,
  type StartOutcome,
} from "./shared";
import { startDeadline } from "./build-packages";
import { RunTicketChecks } from "./ticket-checks";

/** Starting refine, build, sync and fix runs on a ticket. */
export abstract class RunStarts extends RunTicketChecks {
  /**
   * Andy's "Have the platform fix it" on a ticket flagged for a platform failure (AI-952): files
   * or reuses its platform fix and starts that fix's build. Checks `start_run` on the ticket's
   * project only; the fix is filed in the platform's project as `system` (one owner today). The
   * fix ticket's key.
   */
  async requestPlatformFix(
    projectId: string,
    ticketId: string,
    actor: EventActor,
  ): Promise<{ fix: string }> {
    requireCan(actor, "start_run", projectId);
    if (!this.platformFixer) {
      throw new DomainError("not_acceptable", "platform fixes aren't available on this server");
    }
    return { fix: await this.platformFixer.requested(projectId, ticketId) };
  }

  /**
   * Andy's "Close the PR and build fresh" on a ticket flagged `fix_cap` (AI-866): closes its PR
   * and starts (or queues) one build from main with the failed checks' log ends. Checks
   * `start_run`; refused when the ticket isn't waiting on used-up fix tasks or had its one already.
   */
  async requestFreshBuild(
    projectId: string,
    ticketId: string,
    actor: EventActor,
  ): Promise<StartOutcome> {
    requireCan(actor, "start_run", projectId);
    if (!this.freshBuilder) {
      throw new DomainError("not_acceptable", "fresh builds aren't available on this server");
    }
    return this.freshBuilder.request(projectId, ticketId, actor);
  }

  /**
   * Andy's "Start an update from main" on a ticket flagged `sync_cap` (AI-658): one more update from main
   * on its PR, outside the daily cap. Checks `start_run`; refused when a task is already running
   * on the ticket or the ticket isn't waiting on the cap.
   */
  async requestUpdate(projectId: string, ticketId: string, actor: EventActor): Promise<Run> {
    requireCan(actor, "start_run", projectId);
    if (!this.updateStarter) {
      throw new DomainError("not_acceptable", "updates from main aren't available on this server");
    }
    return this.updateStarter.requestStart(projectId, ticketId, actor);
  }

  /**
   * A run the owner asks for (UI, API, MCP): owner-only (`start_run`, AI-19), then `start`. The
   * dispatchers and the watchdog's retry call `start` directly: those are the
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
   * `retryOf`: the failed run this one retries (the watchdog's automatic retry).
   * `avoidOverlap` (the dispatcher's starts, ADR-0080): a build whose touches overlap an older
   * build in flight fails like a lost race, so concurrent dispatches can't start both.
   * `byOwner` (`request`, Andy's start): the per-ticket refine and build caps don't apply
   * (ADR-0191: caps bound automatic spend); the dials and spend caps still do.
   */
  async start(
    projectId: string,
    ticketId: string,
    step: string,
    retryOf?: Run,
    opts: {
      avoidOverlap?: boolean;
      fallback?: RouteFallback;
      byOwner?: boolean;
    } = {},
  ): Promise<Run> {
    if (!STARTABLE_STEPS.includes(step as StartableStep)) {
      throw new DomainError("invalid_step", `can't start a ${step} task yet`, [
        `startable steps: ${STARTABLE_STEPS.join(", ")}`,
      ]);
    }
    const startable = step as StartableStep;
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is cancelled; reopen it first`);
    }
    const questions = await this.tracker.listQuestions({ ticketId, status: "answered" });
    const capped = !opts.byOwner;
    if (startable === "refine") await this.checkRefinable(ticket, capped);
    else {
      if (!project.buildEnabled) {
        throw new BuildsOff(project.key, [
          "Andy turns them on in /projects after the live sandbox proof (runbook agent-runs.md §9)",
        ]);
      }
      await this.checkBuildable(await this.withEpic(ticket), project, capped);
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
      throw new SlotFull(`project ${project.key} is at its agent-tasks-at-once dial`, [
        `limit: ${project.runsAtOnce}`,
        ...active.map((r) => `agent task ${r.id} (${r.status})`),
      ]);
    }
    if (everywhere.length >= cap) {
      throw new SlotFull("the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }
    // AI-917: before the run exists, so no failed task is left behind; Andy's start queues.
    this.checkGitHubLimit();

    const limits = STEP_LIMITS[startable];
    // AI-238: the step's route under the project's routing.
    const resolved = await this.routeFor(
      startable === "refine" ? ticket : await this.withEpic(ticket),
      startable,
      // A retry that can't route is reported by retryOrFlag, with the failed run's reason.
      { quiet: !!retryOf, fallback: opts.fallback },
    );
    // ADR-0080: what the run may edit, and a build's ADR number (a retry keeps its run's).
    const touches = runTouches(ticket.touches);
    const reservedAdr =
      startable === "build"
        ? (retryOf?.reservedAdr ?? (await this.reserveAdr(projectId, repo)))
        : null;
    const packages = await this.packagesFor(projectId, ticketId, startable);
    const prompt = await this.promptFor(
      startable,
      ticket,
      repo,
      questions,
      reservedAdr,
      await this.checksAtStart(project, startable),
      // AI-673: an automatic retry's failed run, else the step's latest task if it failed (Andy's
      // start or the dispatcher's after a flag), so no start repeats a failure blind.
      retryOf ?? (await this.lastFailed(projectId, ticketId, startable)),
      packages,
    );
    const run = await this.runs.create({
      projectId,
      ticketId,
      step: startable,
      route: resolved.route,
      routeSkips: routeSkips(resolved),
      tier: startable === "refine" ? null : resolved.tier,
      deadline: startDeadline(this.now(), limits.timeoutMinutes, packages),
      prompt,
      maxTurns: limits.maxTurns,
      attempt: retryOf ? retryOf.attempt + 1 : 1,
      retryOf: retryOf?.id ?? null,
      touches,
      reservedAdr,
      packages,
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
    const older = listedBefore(inProject, run.id);
    const overlapped =
      opts.avoidOverlap === true &&
      run.step === "build" &&
      blockingRun({ id: ticketId, touches: run.touches }, editingRuns(older, this.now())) !== null;
    if (overlapped) {
      await this.fail(run.id, "another build touching the same files started at the same time");
      throw new DomainError("run_limit", `${ticket.key} overlaps a build that just started`);
    }
    if (!won) {
      await this.dropDuplicate(run.id);
      throw new SlotFull(`project ${project.key} has no free agent task slot`, [
        `dial: ${project.runsAtOnce}`,
        `global cap: ${cap}`,
      ]);
    }
    // AI-847 (ADR-0307): a build holds a file lease on its touches until its PR merges or closes.
    const leased = startable === "build" ? await this.takeLease(run, ticket.key, opts) : null;
    const started = retryOf
      ? `Retrying the ${startable} task (attempt ${run.attempt} of ${MAX_RUN_ATTEMPTS})`
      : `Started a ${startable} task (${run.route.model})${skippedNote(resolved)}`;
    // A start that fails from here on gives back the lease it took, never one it only renewed:
    // a rework build's ticket still needs the lease its open PR holds.
    const dropLease = async () => {
      if (leased?.taken && !leased.renewed)
        await this.fileLeases?.release(projectId, ticketId).catch(() => false);
    };
    let budget: number | null;
    try {
      budget = await this.reserveSpend(run);
    } catch (err) {
      await dropLease();
      throw err;
    }
    let dispatched: Run;
    try {
      dispatched = await this.dispatchRun(
        run,
        ticket,
        repo,
        leased?.refused ? `${started}. No file lease: ${leased.refused}` : started,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      await dropLease();
      throw err;
    }
    if (startable === "build") await this.markInProgress(ticket);
    else {
      if (ticket.needsAttention) await this.clearStaleFlag(ticket);
      if (ticket.queuedStep) await this.clearQueued(ticket);
    }
    return dispatched;
  }

  /**
   * AI-847 (ADR-0307): takes the build's file lease on its touches. A lease another ticket holds
   * on an overlapping path refuses it: a dispatcher's start (`avoidOverlap`) then fails like a
   * lost race; Andy's start and a retry run without one (ADR-0080: overlap is Andy's call), and
   * the start comment says why. Null when no leases are kept.
   */
  private async takeLease(
    run: Run,
    ticketKey: string,
    opts: { avoidOverlap?: boolean },
  ): Promise<{ taken: boolean; renewed: boolean; refused: string | null } | null> {
    if (!this.fileLeases || !run.ticketId) return null;
    let outcome;
    try {
      outcome = await this.fileLeases.acquire(run.projectId, {
        ticketId: run.ticketId,
        ticketKey,
        paths: run.touches,
      });
    } catch (err) {
      await this.fail(run.id, `its file lease couldn't be taken: ${String(err)}`);
      throw err;
    }
    if (outcome.taken) return { taken: true, renewed: outcome.renewed, refused: null };
    log("WARNING", "file lease refused", {
      runId: run.id,
      ticket: ticketKey,
      reason: outcome.reason,
    });
    if (opts.avoidOverlap === true) {
      await this.fail(run.id, `file lease refused: ${outcome.reason}`);
      throw new DomainError("run_limit", `${ticketKey} can't start: ${outcome.reason}`);
    }
    return { taken: false, renewed: false, refused: outcome.reason };
  }

  /**
   * AI-700 (ADR-0245): one eval case's agent task, on the case's project: the step's own prompt
   * builder, route (with its effort), limits, sandbox and checks, on a ticket that lives only in
   * the case. The executor checks out the case's commit and publishes nothing. Subscription
   * routes on the cloud executor only: no money is spent (Andy, Dec 9). Inside the global cap and,
   * for build and refine, the project's dial; never retried.
   */
  async startEvalCase(
    evalRunId: string,
    c: TaskEvalCase,
    project: Project,
    /** AI-883: a branch run's branch tip, whose procedure the task reads; null: main's. */
    procedureSha: string | null = null,
    /** AI-1193: a comparison configuration's route for this step; null: the project's. */
    route: Route | null = null,
  ): Promise<Run> {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    // Refine and review (AI-1136) are read-only: they run with builds off too.
    if (c.step !== "refine" && c.step !== "review" && !project.buildEnabled) {
      throw new BuildsOff(project.key);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const ticket = evalTicket(c, project, this.now());
    // AI-1136: a review case runs on the live review workflows' model, unless compared.
    const chosen = await this.evalRoute(
      ticket,
      c.step,
      route ?? (c.step === "review" ? { ...REVIEW_EVAL_ROUTE } : null),
    );
    // AI-1154: a case may name its own checks, scoped to what it changes.
    const checks = c.checks ?? (await this.checksAtStart(project, c.step));
    const limits =
      c.step === "fix"
        ? FIX_RUN_LIMITS
        : c.step === "review"
          ? REVIEW_EVAL_LIMITS
          : STEP_LIMITS[c.step];
    const fix = c.fix;
    // AI-1136: a review case's prompt is its diff, after its agent's procedure.
    const prompt = c.review
      ? reviewEvalPrompt(c, repo)
      : fix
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
        : await this.promptFor(c.step as StartableStep, ticket, repo, [], null, checks);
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
        ...(await this.evalGraderInputs(c, project.id)),
        checks: c.checks,
        procedureSha,
        review: c.review ? { agent: c.review.agent, expect: c.review.expect } : null,
      },
    });
    const after = await this.inFlightAfterCreate(run.id);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      (!counts ||
        after
          .filter((r) => r.projectId === project.id)
          .filter(countsForDial)
          .slice(0, project.runsAtOnce)
          .some((r) => r.id === run.id));
    if (!won) {
      await this.dropDuplicate(run.id);
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    return this.dispatchRun(run, null, repo, `Started an eval task (${run.route.model})`);
  }

  /**
   * An eval task's route: the step's from the project's routing, or a comparison's override
   * (AI-1193), on Claude Code and the subscription only, whichever it is.
   */
  private async evalRoute(ticket: Ticket, step: TaskEvalCase["step"], route: Route | null) {
    const routed = await this.routeFor(ticket, step, { quiet: true });
    const chosen = route ? { ...routed, route } : routed;
    if (chosen.route.harness !== "claude-code") {
      throw new DomainError(
        "not_buildable",
        `its ${step} route uses ${chosen.route.harness}; task evals run on Claude Code only`,
      );
    }
    if (PROVIDER_BILLING[chosen.route.provider] !== "subscription") {
      throw new DomainError(
        "not_buildable",
        `its ${step} route (${chosen.route.provider}) bills per use; task evals run on the subscription only`,
      );
    }
    return chosen;
  }

  /** AI-1157: end a just-created task if the read fails, so the freed case can't start twice. */
  private async inFlightAfterCreate(runId: string): Promise<Run[]> {
    try {
      return await this.inFlightEverywhere();
    } catch (err) {
      await this.fail(runId, "the start failed after its task was recorded");
      throw err;
    }
  }

  /**
   * AI-701: an eval case's graders' inputs. The judge runs on the project's cheap tier, on the
   * subscription and Claude Code only; with none, the case can't pass its judged criteria.
   */
  private async evalGraderInputs(c: TaskEvalCase, projectId: string) {
    return {
      knownGoodSha: c.step === "refine" || c.step === "review" ? null : c.knownGoodSha,
      hiddenTests: c.step === "refine" || c.step === "review" ? [] : c.hiddenTests,
      criteria:
        c.step === "build"
          ? c.ticket.acceptanceCriteria
          : c.step === "refine"
            ? (c.expect?.acceptanceCriteria ?? [])
            : [],
      // AI-1136: a review case is graded on its findings, with no judge.
      judgeModel:
        c.step === "fix" || c.step === "review" ? null : await this.judgeModelFor(projectId),
    };
  }

  /**
   * AI-701: the eval judge's model, the project's first cheap-tier subscription route on Claude
   * Code. AI-1257: the scorers run on it too.
   */
  protected async judgeModelFor(projectId: string): Promise<string | null> {
    const routing = await this.routingOf(projectId);
    const route = routing.tiers.cheap.find(
      (r) =>
        r.harness === "claude-code" &&
        PROVIDER_BILLING[r.provider] === "subscription" &&
        JUDGE_MODEL_ID.test(r.model),
    );
    // AI-1420: the version the catalog names, never the family name.
    return route ? modelIdFor(await this.modelCatalog(), route.model) : null;
  }

  /**
   * A sync run on an open agent PR (AI-72, ADR-0083): the `SyncRuns` dispatcher checked the caps.
   * Counts against the global cap, not the project's dial; one run per ticket at a time; builds
   * must be on (it runs in the build sandbox). The oldest run wins a race, as for `start`.
   * `again` (AI-1365): the update from main this one tries again, after the branch moved.
   */
  async startSync(projectId: string, ticketId: string, target: SyncTarget, again?: Run) {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (!project.buildEnabled) {
      throw new BuildsOff(project.key);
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
    const prompt = syncPrompt(ticket, repo, target, await this.checksAtStart(project, "sync"));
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
      ...tryOf(again),
      syncRun: {
        ...target,
        outcome: null,
        pushedSha: null,
        conflictFiles: [],
        reason: null,
      },
    });
    const after = await this.inFlightEverywhere();
    // AI-658: two starts at once on one ticket both pass the check above; the older task wins.
    const firstOnTicket =
      after.find((r) => r.projectId === projectId && r.ticketId === ticketId)?.id === run.id;
    if (!firstOnTicket || !after.slice(0, cap).some((r) => r.id === run.id)) {
      await this.dropDuplicate(run.id);
      throw new DomainError(
        "run_limit",
        firstOnTicket
          ? "the cap on agent tasks across all projects is reached"
          : `${ticket.key} already has an agent task in flight`,
      );
    }
    const budget = await this.reserveSpend(run);
    let started: Run;
    try {
      started = await this.dispatchRun(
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
    await this.clearHoldWhileSyncing(projectId, ticketId, target);
    return started;
  }

  /**
   * AI-891: a PR an update from main is working on isn't ready for Andy's merge, so its
   * `merge_hold` flag leaves Needs-you; the gate flags it again once the new head is clean. Never
   * fails the start: a flag left behind clears on the gate's next read of the pushed head.
   */
  private async clearHoldWhileSyncing(projectId: string, ticketId: string, target: SyncTarget) {
    try {
      const fresh = await this.tracker.getTicket(projectId, ticketId);
      if (!fresh) return;
      const cleared = await clearMergeHold(
        this.tracker,
        fresh,
        target.number,
        "it conflicts with main, and an update from main is merging main into it",
        this.now(),
      );
      // The build task forgets its flag too, so the gate flags the clean synced head again.
      if (cleared && target.buildRunId) {
        await this.runs.update(target.buildRunId, { gateFlaggedAt: null }, ["succeeded"]);
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "merge hold not cleared at sync start",
          component: "runs",
          ticketId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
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
    reviews: readonly ReviewFindings[] = [],
  ): Promise<Run> {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (!project.buildEnabled) {
      throw new BuildsOff(project.key);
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
    const checks = [
      ...failures.slice(0, FIX_LIMITS.checks).map((f) => f.name),
      ...reviews.slice(0, FIX_LIMITS.reviews).map((r) => r.name),
    ];
    const run = await this.runs.create({
      projectId,
      ticketId,
      step: "fix",
      route: build.route,
      tier: build.tier,
      deadline: new Date(
        this.now().getTime() + FIX_RUN_LIMITS.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt: fixPrompt(
        ticket,
        repo,
        target,
        failures,
        await this.checksAtStart(project, "fix"),
        reviews,
      ),
      maxTurns: FIX_RUN_LIMITS.maxTurns,
      attempt: 1,
      retryOf: null,
      fixRun: {
        ...target,
        checks,
        outcome: null,
        answerable: mayAnswer(failures, reviews),
        pushedSha: null,
        reason: null,
      },
    });
    const after = await this.inFlightEverywhere();
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      after.find((r) => r.projectId === projectId && r.ticketId === ticketId)?.id === run.id;
    if (!won) {
      await this.dropDuplicate(run.id);
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        ticket,
        repo,
        `Started a fix task: ${checks.join(", ")} failed on PR #${target.number}${reviews.length > 0 ? ", with the review findings" : ""} (${run.route.model})${skippedNote(build)}`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }
}
