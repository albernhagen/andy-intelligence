import {
  checkCommandsOf,
  ADR_NUMBER_MAX,
  DEFAULT_ROUTING,
  RUNNER_LIMITS,
  notFound,
  MICRO_USD_PER_USD,
  type BillingType,
  type CodeHost,
  type InFlightRun,
  type Executor,
  type RunUsage,
  type QuotaStore,
  type Run,
  type Runner,
  type RunStore,
  type RoutingConfigStore,
  type Stage,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
  type NightLaunchStore,
  type BaseBranch,
  type NeedsYouReason,
  type ModelCatalog,
} from "@andy/contracts";
import type { PlatformFixer } from "../platform-fixes";
import { buildBaseBranch } from "../night-branch";
import type { EpicMode } from "../epic-mode";
import { globalCap, isInFlight } from "../dispatch-caps";
import { highestAdrOnDefaultBranch } from "../adr-numbers";
import { cascadesFrom, withEpicOverrides } from "../overrides";
import { DEFAULT_MODEL_CATALOG } from "../model-catalog";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor } from "../builds";
import type { NightUnattended } from "../night-unattended";
import { RefineGate } from "../refine-gate";
import { DomainError } from "../errors";
import type { EpicBreakdownService } from "../epic-breakdown";
import type { MilestoneReviewService } from "../milestone-review";
import type { WeeklyReviewService } from "../weekly-reviews";
import { ticketByRef } from "../ticket-reads";
import { effectiveRouting, type EffectiveRouting } from "../route-resolver";
import type { DigestSummaryResults } from "../digest-summary";
import type { VerifyResults } from "../verify-dispatch";
import type { ProjectTaskResults } from "../project-tasks";
import type { SpendGate } from "../spend-gate";
import { dispatchQuotaLevel, subscriptionQuotaLevels } from "../route-fallback";
import {
  type StartableStep,
  oldestFirst,
  helperAllowance,
  countsForDial,
  type RunCaller,
  isLocalCaller,
  log,
  TASK_REPLACED_CAUSES,
} from "./shared";

/** The run service's stores, routing, spend reservations and the steps every layer shares (AI-727). */
export abstract class RunServiceBase {
  constructor(
    protected readonly tracker: WorkTracker,
    protected readonly runs: RunStore,
    /** Null when no executor is configured (local dev, GitHub not connected). */
    protected readonly executor: Executor | null,
    protected readonly now: () => Date = () => new Date(),
    /** Null when no queue is configured (local dev): runs then have no watchdog. */
    protected readonly watchdog: WatchdogQueue | null = null,
    /**
     * Called once a run ends (its report is recorded, or the watchdog ends it), so the next
     * waiting ticket can start (the refine dispatcher, ADR-0054). Its errors are logged only.
     */
    protected readonly onRunEnded: ((projectId: string) => Promise<void>) | null = null,
    /**
     * Lists the repo's ADR folder to reserve build runs' ADR numbers (ADR-0080) and reads the
     * project brief for the prompt (AI-112); null: neither.
     */
    protected readonly codeHost: Pick<CodeHost, "getRepo" | "listFiles" | "readFile"> | null = null,
    /**
     * Whether a local runner that serves the project is present (ADR-0089); null: no runners,
     * so a `local` default runs on the cloud executor and a `local` override waits.
     */
    protected readonly runnerPresence: ((projectId: string) => Promise<boolean>) | null = null,
    /** Night launches (AI-122): a launched story's build gets its epic branch; null: none. */
    protected readonly launches: Pick<NightLaunchStore, "findActive"> | null = null,
    /** Night launches (AI-123): stories stop for the night; null: no launches. */
    protected readonly night: NightUnattended | null = null,
    /** Model routing (AI-238: M9.6), read once per start; null: `DEFAULT_ROUTING`. */
    protected readonly routing: Pick<RoutingConfigStore, "getGlobal" | "getProject"> | null = null,
    /** AI-248: reserves pay_per_use tasks' spend; without it every pay_per_use start is refused. */
    protected readonly spendGate: SpendGate | null = null,
    /** Stores plan-project and ideate results (AI-134); null: those tasks can't start. */
    protected readonly projectTasks: ProjectTaskResults | null = null,
    /** Stores and fails digest summaries (AI-323); null: summarize tasks can't start. */
    protected readonly digestSummaries: DigestSummaryResults | null = null,
    /** The `epic` merge mode (AI-216): a child ticket builds on its epic's branch; null: off. */
    protected readonly epicMode: Pick<EpicMode, "baseBranch"> | null = null,
    /** Epic breakdowns (AI-383): checks and prompts plan-epic tasks, stores results; null: off. */
    protected readonly epicTasks: Pick<
      EpicBreakdownService,
      "prepareTask" | "applyRun"
    > | null = null,
    /** Applies verify verdicts (AI-188: M6.7); null: post-deploy checks can't start. */
    protected readonly verifyResults: Pick<
      VerifyResults,
      "apply" | "target" | "ended"
    > | null = null,
    /** The model catalog (AI-477): run costs price aliases and new models from it. */
    protected readonly modelCatalog: () => Promise<ModelCatalog> = async () =>
      DEFAULT_MODEL_CATALOG,
    /** Milestone reviews (AI-483): checks, prompts and stores milestone-review tasks; null: off. */
    protected readonly milestoneTasks: Pick<
      MilestoneReviewService,
      "prepareTask" | "started" | "startFailed" | "applyRun" | "ended"
    > | null = null,
    /** Weekly system reviews (AI-588): stores their results; null: they can't start. */
    protected readonly weeklyReviews: Pick<WeeklyReviewService, "applyRun"> | null = null,
  ) {}

  /** AI-654 (ADR-0237): files platform fixes for builds the platform failed; null: flag as before. */
  protected platformFixer: PlatformFixer | null = null;

  /** Wired after construction: the fixer starts its fix builds through this service. */
  setPlatformFixer(fixer: PlatformFixer | null): void {
    this.platformFixer = fixer;
  }

  /** AI-722 (ADR-0248): subscription quota readings; null: quota reads unknown. */
  protected quota: Pick<QuotaStore, "latest"> | null = null;

  /** Wired after construction: the cap across projects follows quota (`globalCap`). */
  setQuota(quota: Pick<QuotaStore, "latest"> | null): void {
    this.quota = quota;
  }

  /**
   * The cap on agent tasks across all projects for a start in `projectId` (AI-722, ADR-0248): 8
   * while the project's subscriptions read `ok`, 4 otherwise, so every start, by hand or
   * automatic, needs a fresh reading with room to go past the old cap.
   */
  async globalCapFor(projectId: string): Promise<number> {
    const routing = await this.routingOf(projectId);
    const levels = await subscriptionQuotaLevels(this.quota, routing, this.now());
    return globalCap(dispatchQuotaLevel(levels, routing.providers));
  }

  /** The refine gate with this service's tracker, clock and night launches. */
  refineGate(): RefineGate {
    return new RefineGate(this.tracker, this.now, this.night);
  }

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

  /** Whether a local runner serving the project is present now (ADR-0089). */
  async runnerPresent(projectId: string): Promise<boolean> {
    return this.runnerPresence ? this.runnerPresence(projectId) : false;
  }

  /** Whether runs can be dispatched at all (an executor is configured). */
  get canDispatch(): boolean {
    return this.executor !== null;
  }

  async list(projectId: string, ticketId: string): Promise<Run[]> {
    await this.requireTicket(projectId, ticketId);
    return this.runs.listForTicket(projectId, ticketId);
  }

  /**
   * One agent task (AI-101 run page, AI-293 MCP `get_run`). Another project's task answers
   * exactly like an unknown id, so a project in the request can't read across projects.
   */
  async get(projectId: string, runId: string): Promise<Run> {
    const run = await this.runs.get(runId);
    if (!run || run.projectId !== projectId) throw notFound("agent task", runId);
    return run;
  }

  /** The project's routing (AI-435): its own config, else global's defaults. */
  async routingOf(projectId: string): Promise<EffectiveRouting> {
    if (!this.routing) return effectiveRouting(DEFAULT_ROUTING, null, projectId);
    const [global, project] = await Promise.all([
      this.routing.getGlobal(),
      this.routing.getProject(projectId),
    ]);
    return effectiveRouting(global, project, projectId);
  }

  /** When a lease taken or renewed now runs out. */
  protected leaseEnd(): string {
    return new Date(this.now().getTime() + RUNNER_LIMITS.leaseSeconds * 1000).toISOString();
  }

  /** The project's check commands (AI-670), read when the task starts; the default when unset. */
  protected async checksFor(projectId: string): Promise<string[]> {
    const project = await this.tracker.getProject(projectId);
    return checkCommandsOf(project ?? {});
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

  /** Lets the next waiting ticket start (the refine dispatcher); logs, never throws. */
  protected async runEnded(run: Run): Promise<void> {
    // AI-323: a summarize run that ended without storing its summary fails it (no-op otherwise).
    if (run.step === "summarize" && this.digestSummaries) await this.digestSummaries.ended(run);
    // AI-188: a post-deploy check that ended without a verdict leaves its deployment waiting again, so
    // the retry below starts another (each ticket in at most MAX_VERIFY_TASKS_PER_TICKET).
    if (run.step === "verify" && this.verifyResults) await this.verifyResults.ended(run);
    // AI-483: a review task that ended without its result shows the review failed (no-op otherwise).
    if (run.step === "milestone-review" && this.milestoneTasks)
      await this.milestoneTasks.ended(run);
    if (!this.onRunEnded) return;
    await this.onRunEnded(run.projectId).catch((err: unknown) =>
      log("ERROR", "next run after a run ended failed", { runId: run.id, error: String(err) }),
    );
  }

  /** Stage of each ticket a `blockedBy` entry can name, by key and by id (see unfinishedBlockers). */
  async blockerStages(ticket: Ticket): Promise<Map<string, Stage>> {
    const stages = new Map<string, Stage>();
    // One read per blocker, not one list per project (AI-222); a failed read leaves it unknown.
    await Promise.all(
      ticket.blockedBy.map(async (ref) => {
        const t = await ticketByRef(this.tracker, ticket.projectId, ref).catch(() => null);
        if (!t) return;
        stages.set(ref, t.stage);
        stages.set(t.key, t.stage);
        stages.set(t.id, t.stage);
      }),
    );
    return stages;
  }

  /**
   * A new refine or plan task was dispatched: the older flag no longer says why the ticket waits
   * (ADR-0177), and the task now works on it. AI-719: the flag goes with its reason (dropping only
   * the reason left MEDI-15 in Needs-you with none); the task flags it again if it needs Andy.
   * Only flags the new task replaces: a failed task, or a refine, plan or start step's own system
   * cause. Any other flag (a `todo` hand step, a person's flag, open questions, Verifying) keeps its
   * reason and stays. Logs, never throws: the run is dispatched either way.
   */
  protected async clearStaleFlag(ticket: Ticket): Promise<void> {
    const r = ticket.needsYouReason;
    if (!r) return;
    if (r.kind === "system" && !TASK_REPLACED_CAUSES.has(r.cause)) return;
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      );
    } catch (err) {
      log("ERROR", "stale Needs-you reason not cleared", {
        ticket: ticket.key,
        error: String(err),
      });
    }
  }

  /** The ticket's runs queued or running (ADR-0163: a session's backward move waits for them). */
  async activeForTicket(projectId: string, ticketId: string): Promise<Run[]> {
    return (await this.runs.listActive(projectId)).filter((r) => r.ticketId === ticketId);
  }

  /** Queues the run's next lease check at its lease's end; logs (doesn't throw) on failure. */
  protected async scheduleLease(run: Run): Promise<"scheduled" | "duplicate" | null> {
    if (!run.localRun) return null;
    if (!this.watchdog) {
      log("WARNING", "no watchdog queue: the local run's lease is unwatched", { runId: run.id });
      return null;
    }
    try {
      return await this.watchdog.scheduleCheck({
        kind: "lease",
        runId: run.id,
        at: run.localRun.leaseExpiresAt,
      });
    } catch (err) {
      // The deadline check still ends the run; only an early end of a lost run is missed.
      log("ERROR", "lease check not queued", { runId: run.id, error: String(err) });
      return null;
    }
  }

  /** Queues the run's watchdog check at its deadline; logs (doesn't throw) on failure. */
  protected async scheduleWatchdog(run: Run): Promise<void> {
    if (!run.deadline) return;
    if (!this.watchdog) {
      log("WARNING", "no watchdog queue: the run is unwatched", { runId: run.id });
      return;
    }
    try {
      await this.watchdog.schedule({ runId: run.id, at: run.deadline });
    } catch (err) {
      // The run still works; without its check a lost report leaves it `running` (it stops
      // blocking new runs at the deadline, see inFlight).
      log("ERROR", "watchdog check not queued", { runId: run.id, error: String(err) });
    }
  }

  /** A run that failed for good stops its story for the night, if a launch covers it (AI-123). */
  protected async stopForTheNight(run: Run, reason: string): Promise<void> {
    if (!this.night || !run.ticketId) return;
    await this.night.stopStory(run.projectId, run.ticketId, reason);
  }

  /**
   * Flags the run's ticket Needs-you with `why` as a comment and `reason` stored on the ticket
   * (ADR-0177), so the ticket page, inbox and MCP say why. Logs, never throws.
   */
  protected async flagNeedsYou(run: Run, why: string, reason: NeedsYouReason): Promise<void> {
    if (!run.ticketId) return;
    try {
      await this.tracker.updateTicket(
        run.projectId,
        run.ticketId,
        { fields: { needsAttention: true, needsYouReason: reason } },
        "system",
      );
      await this.tracker.addComment(run.projectId, run.ticketId, `Needs you: ${why}.`, "system");
      log("WARNING", "run flagged Needs-you", { runId: run.id, reason: why });
    } catch (err) {
      log("ERROR", "couldn't flag the ticket Needs-you", { runId: run.id, error: String(err) });
    }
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

  /**
   * The project's runs in flight (`isInFlight`, as the dispatcher counts them) with what they
   * touch, oldest first (ADR-0080 in-flight view).
   */
  async inFlight(projectId: string): Promise<InFlightRun[]> {
    if (!(await this.tracker.getProject(projectId))) throw notFound("project", projectId);
    const active = await this.runs.listActive(projectId);
    // Only the tickets with a run in flight, by id (AI-222); runs are capped, the project isn't.
    const ids = [...new Set(active.flatMap((r) => r.ticketId ?? []))];
    const tickets = await Promise.all(ids.map((id) => this.tracker.getTicket(projectId, id)));
    const byId = new Map(tickets.flatMap((t) => (t ? [[t.id, t] as const] : [])));
    const now = this.now();
    // By start time, as the view shows it; runs created in the same instant still order stably.
    const since = (r: Run) => r.startedAt ?? r.createdAt ?? "";
    return active
      .filter((r) => isInFlight(r, now))
      .sort((a, b) => since(a).localeCompare(since(b)) || a.id.localeCompare(b.id))
      .map((r) => {
        const ticket = r.ticketId ? byId.get(r.ticketId) : undefined;
        return {
          runId: r.id,
          ticketKey: ticket?.key ?? null,
          ticketTitle: ticket?.title ?? null,
          step: r.step,
          status: r.status === "queued" ? "queued" : "running",
          branch:
            r.branch ??
            r.syncRun?.branch ??
            (ticket && r.step === "build" ? branchFor(ticket.key, r.id) : null),
          pullRequest: r.links.pullRequest ?? r.syncRun?.pullRequest ?? null,
          startedAt: r.startedAt ?? r.createdAt,
          touches: r.touches,
          reservedAdr: r.reservedAdr,
        };
      });
  }

  /**
   * Runs in flight in the project (counted against its dial: every step but sync, ADR-0083) and
   * across all projects (the global cap: every step), ADR-0079.
   */
  async activeCounts(projectId: string): Promise<{ project: number; global: number }> {
    const runs = await this.inFlightEverywhere();
    return {
      project: runs.filter((r) => r.projectId === projectId && countsForDial(r)).length,
      global: runs.length,
    };
  }

  /**
   * Runs in flight across all projects, oldest first (ties by id, so every caller orders them
   * the same way). A run past its deadline no longer counts, so a lost report can't block a
   * project until the watchdog (M1.6b) settles it.
   */
  protected async inFlightEverywhere(): Promise<Run[]> {
    const now = this.now();
    const projects = await this.tracker.listProjects();
    const active = await Promise.all(projects.map((p) => this.runs.listActive(p.id)));
    return active
      .flat()
      .filter((r) => isInFlight(r, now))
      .sort(oldestFirst);
  }

  /**
   * AI-248: a pay_per_use run reserves its worst case before it is handed to an executor; the
   * per-task budget it returns goes into the run request. Subscription runs reserve nothing
   * (null). Refused or unknown: the run is failed and `spend_cap` thrown, so dispatch idles.
   */
  protected async reserveSpend(run: Run): Promise<number | null> {
    if (PROVIDER_BILLING[run.route.provider] !== "pay_per_use") return null;
    try {
      if (!this.spendGate) {
        throw new DomainError("spend_cap", "no paid agent task: no spend ledger is configured");
      }
      // The local runner has no harness that enforces a budget yet: no paid task runs there.
      if (run.localRun) {
        throw new DomainError(
          "spend_cap",
          "no paid agent task: the local runner can't enforce a budget",
        );
      }
      return (await this.spendGate.reserve(run)).budgetMicroUsd;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.fail(run.id, message);
      if (err instanceof DomainError && err.code === "spend_cap") throw err;
      log("ERROR", "spend reserve failed", { runId: run.id, error: message });
      throw new DomainError("spend_cap", `no paid agent task: ${message}`);
    }
  }

  /**
   * AI-248: closes an ended run's reservation, if it has one; never throws. `usage` is the
   * report's (null when missing): settled at the actual cost or the full reservation. Without a
   * report it is released only if the run never fetched its instructions, else kept in full.
   */
  protected async closeSpend(ended: Run, usage?: RunUsage | null): Promise<void> {
    if (!this.spendGate || PROVIDER_BILLING[ended.route.provider] !== "pay_per_use") return;
    const runId = ended.id;
    const fresh = await this.runs.get(runId).catch((err: unknown) => {
      log("ERROR", "run unreadable while closing its spend", { runId, error: String(err) });
      return null;
    });
    // A report's usage covers the agent only: the helper calls count at their full allowance.
    const helpers = usage ? helperAllowance(ended.step) : 0;
    await this.spendGate.close(runId, fresh, usage, helpers);
  }

  /** Marks a queued run failed; logs (doesn't throw) if that write fails too. */
  protected async fail(runId: string, error: string): Promise<void> {
    await this.runs
      .update(
        runId,
        { status: "failed", endedAt: this.now().toISOString(), error: error.slice(0, 2000) },
        ["queued"],
      )
      .catch((e: unknown) =>
        log("ERROR", "couldn't mark the run failed", { runId, error: String(e) }),
      );
  }

  /**
   * The run, if `caller` is the executor run it was dispatched as, or the local runner that
   * claimed it; `forbidden` otherwise (a cloud caller never matches a local run, nor the reverse).
   */
  protected async requireCaller(runId: string, caller: RunCaller): Promise<Run> {
    const run = await this.runs.get(runId);
    if (!run) throw notFound("run", runId);
    if (isLocalCaller(caller)) {
      if (run.localRun?.runnerId === caller.runnerId) return run;
      log("WARNING", "run callback from the wrong runner", { runId, runnerId: caller.runnerId });
      throw new DomainError("forbidden", "this run was not claimed by the caller");
    }
    const expected = run.executor;
    const matches =
      expected !== null &&
      expected.repo.toLowerCase() === caller.repo.toLowerCase() &&
      expected.ref === caller.ref &&
      expected.externalId === caller.externalId;
    if (!matches) {
      log("WARNING", "run callback from the wrong caller", { runId, caller, expected });
      throw new DomainError("forbidden", "this run was not started for the caller");
    }
    // ADR-0096: the repo must still be registered to the run's own project, so a run of one
    // project never acts through another project's repo.
    const project = await this.tracker.getProject(run.projectId);
    const lower = caller.repo.toLowerCase();
    if (!project?.repos.some((r) => r.toLowerCase() === lower)) {
      log("WARNING", "run callback from a repo outside the run's project", {
        runId,
        projectId: run.projectId,
        repo: caller.repo,
      });
      throw new DomainError(
        "forbidden",
        "the caller's repo is not registered to the run's project",
      );
    }
    return run;
  }

  /**
   * The ticket with its epic's overrides (AI-116), for the build checks and route only: one read
   * when it has a parent. Never stored.
   */
  protected async withEpic(ticket: Ticket): Promise<Ticket> {
    if (!ticket.parentId) return ticket;
    const parent = await this.tracker.getTicket(ticket.projectId, ticket.parentId);
    return withEpicOverrides(ticket, cascadesFrom(parent));
  }

  protected async requireTicket(projectId: string, ticketId: string): Promise<Ticket> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    return ticket;
  }
}
