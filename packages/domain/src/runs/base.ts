// Part of the run service (AI-727: split from runs.ts).
import {
  ACTIVE_RUN_STATUSES,
  DEFAULT_ROUTING,
  checkCommandsOf,
  notFound,
  type Project,
  type CodeHost,
  type InFlightRun,
  type Executor,
  type RunUsage,
  type QuotaStore,
  type Run,
  type RunStep,
  type RunStore,
  type RoutingConfigStore,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
  type NeedsYouReason,
  type ModelCatalog,
  type FileLease,
  type EventActor,
  type Route,
  type RoutedStep,
  type TierKey,
  type RouteSkip,
} from "@andy/contracts";
import type { FileLeases } from "../file-leases";
import { hasOpenPullRequest } from "../linked-pull-request";
import { sharedFiles, sharedFilesLines } from "../shared-files";
import type { PackagesPrFlow } from "../packages-prs";
import type { PlatformFixer } from "../platform-fixes";
import { globalCap, isInFlight } from "../dispatch-caps";
import { cascadesFrom, withEpicOverrides } from "../overrides";
import { RUNNER_BACKUP_CHECK_MS, RUNNER_CHECK_MS } from "../watchdog";
import { DEFAULT_MODEL_CATALOG } from "../model-catalog";
import { PROVIDER_BILLING } from "../provider-billing";
import { branchFor } from "../builds";
import { detectChecks } from "../check-detection";
import { RefineGate } from "../refine-gate";
import { DomainError, GitHubLimited } from "../errors";
import type { CiReader } from "./ci-coverage";
import type { EpicBreakdownService } from "../epic-breakdown";
import type { WeeklyReviewService } from "../weekly-reviews";
import type { AgentFileNotes } from "../agent-file-notes";
import type { ImproveService } from "../improve-weekly";
import {
  effectiveRouting,
  resolveRoute,
  skippedText,
  type EffectiveRouting,
} from "../route-resolver";
import type { VerifyResults } from "../verify-dispatch";
import type { ProjectTaskResults } from "../project-tasks";
import type { SpendGate } from "../spend-gate";
import { dispatchQuotaLevel, subscriptionQuotaLevels } from "../route-fallback";
import {
  oldestFirst,
  helperAllowance,
  countsForDial,
  type RunCaller,
  log,
  type StartOutcome,
  routeSkips,
  EDITING_STEPS,
  DUPLICATE_START,
} from "./shared";

/** AI-1401: how far back, and how many ended runs, the shared-files list reads. */
const SHARED_FILES_DAYS = 90;
const SHARED_FILES_READ_MAX = 500;

/**
 * The run service's state and the helpers every step shares: its ports and settings, run and
 * ticket reads, spend, failing a run, and queueing its watchdog check.
 */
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
    protected readonly codeHost:
      | (Pick<CodeHost, "getRepo" | "listFiles" | "readFile"> &
          // AI-867: a fix build after a failed deploy reads the deploy run's failed jobs and log.
          Partial<Pick<CodeHost, "listHeadChecks" | "checkLog">> &
          // AI-880: an accepted preview verdict's table in the PR's description.
          Partial<Pick<CodeHost, "getPullRequest" | "editPullRequestBody">> &
          // AI-1529: main's tip when an update from main or a fix task starts.
          Partial<Pick<CodeHost, "branchSha">> &
          // AI-881: a draft agent PR is marked ready for review when its preview check passes.
          Pick<CodeHost, "setPullRequestDraft">)
      | null = null,
    /** Model routing (AI-238: M9.6), read once per start; null: `DEFAULT_ROUTING`. */
    protected readonly routing: Pick<RoutingConfigStore, "getGlobal" | "getProject"> | null = null,
    /** AI-248: reserves pay_per_use tasks' spend; without it every pay_per_use start is refused. */
    protected readonly spendGate: SpendGate | null = null,
    /** Stores project-level task results (AI-134); null: those tasks can't start. */
    protected readonly projectTasks: ProjectTaskResults | null = null,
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
    /** Weekly system reviews (AI-588): stores their results; null: they can't start. */
    protected readonly weeklyReviews: Pick<WeeklyReviewService, "applyRun"> | null = null,
  ) {}

  /** AI-1117: the weekly Improve task's results; null: Improve tasks can't start. */
  protected improve: Pick<ImproveService, "applyRun" | "ended"> | null = null;

  /** Wired after construction: the Improve service starts its tasks through this service. */
  setImprove(improve: RunServiceBase["improve"]): void {
    this.improve = improve;
  }

  /** AI-1575 (ADR-0792): stores the agent rules file edits a publish left out; null: not stored. */
  protected agentFileNotes: Pick<AgentFileNotes, "record"> | null = null;

  /** Wired after construction, like the Improve service, which reads the notes. */
  setAgentFileNotes(notes: RunServiceBase["agentFileNotes"]): void {
    this.agentFileNotes = notes;
  }

  /** AI-654 (ADR-0237): files platform fixes for builds the platform failed; null: flag as before. */
  protected platformFixer: PlatformFixer | null = null;

  /** Wired after construction: the fixer starts its fix builds through this service. */
  setPlatformFixer(fixer: PlatformFixer | null): void {
    this.platformFixer = fixer;
  }

  /** AI-1557: reads the project's CI for the checks a build couldn't run; null: not read. */
  protected ciReader: CiReader | null = null;

  /** Wired after construction: the API brings the YAML parser. */
  setCiReader(reader: CiReader | null): void {
    this.ciReader = reader;
  }

  /** AI-1435 (ADR-0706): opens the PR that adds a stopped build's packages; null: flag as before. */
  protected packagesPrs: PackagesPrFlow | null = null;

  /** Wired after construction: it starts the waiting build again through this service. */
  setPackagesPrs(flow: PackagesPrFlow | null): void {
    this.packagesPrs = flow;
  }

  /** AI-866: a `fix_cap` ticket's fresh build (close its PR, build from main); null: none. */
  protected freshBuilder: {
    request(projectId: string, ticketId: string, actor: EventActor): Promise<StartOutcome>;
  } | null = null;

  /** Wired after construction: the fresh build starts its build through this service. */
  setFreshBuilder(builder: RunServiceBase["freshBuilder"]): void {
    this.freshBuilder = builder;
  }

  /** AI-658, AI-1529: Andy's own start of an update from main on a flagged ticket; null: none. */
  protected updateStarter: {
    requestStart(projectId: string, ticketId: string, actor: EventActor): Promise<Run>;
  } | null = null;

  /** Wired after construction: the update-from-main dispatcher starts its task through this service. */
  setUpdateStarter(starter: RunServiceBase["updateStarter"]): void {
    this.updateStarter = starter;
  }

  /** AI-700 (ADR-0245): told when an eval task ends, so its eval run moves on; null: none. */
  protected taskEvals: { ended(run: Run): Promise<void> } | null = null;

  /** Wired after construction: the eval service starts its tasks through this service. */
  setTaskEvals(listener: { ended(run: Run): Promise<void> } | null): void {
    this.taskEvals = listener;
  }

  /** AI-1256: the random number in [0, 1) that samples a task for scorers; tests replace it. */
  protected random: () => number = Math.random;

  /** Wired after construction (tests): a fixed sampling roll. */
  setRandom(random: () => number): void {
    this.random = random;
  }

  /** AI-729: the platform commit this control plane was built from; null: unknown. */
  protected procedureSha: string | null = null;

  /**
   * Wired at start-up from the image's build commit. Every task reads its procedure and result
   * schema at that commit, so the result matches what this control plane checks.
   */
  setProcedureSha(sha: string | null): void {
    this.procedureSha = sha !== null && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /**
   * AI-917: when GitHub's API limit for the App lets calls resume, or null while it isn't used
   * up. A start then refuses before creating a run (`GitHubLimited`); Andy's queues.
   */
  protected gitHubLimitedUntil: () => Date | null = () => null;

  /** Wired after construction from the code host's limit state (AI-917). */
  setGitHubLimit(limitedUntil: () => Date | null): void {
    this.gitHubLimitedUntil = limitedUntil;
  }

  /** Throws `GitHubLimited` while GitHub's API limit for the App is used up (AI-917). */
  protected checkGitHubLimit(): void {
    const until = this.gitHubLimitedUntil();
    if (until && until.getTime() > this.now().getTime()) throw new GitHubLimited(until);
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

  /** The refine gate with this service's tracker and clock. */
  refineGate(): RefineGate {
    return new RefineGate(this.tracker, this.now);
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

  /**
   * A ticketless step's agent-task route under the project's routing, with the routes passed over
   * (`Run.routeSkips`), or `no_route` with why (AI-1046).
   */
  protected async agentRoute(
    projectId: string,
    step: RoutedStep,
    ticketTier: TierKey,
  ): Promise<{ route: Route; tier: TierKey; skips: RouteSkip[] }> {
    const resolved = resolveRoute(step, ticketTier, await this.routingOf(projectId));
    if (resolved.route && resolved.route.harness !== "direct") {
      return { route: resolved.route, tier: resolved.tier, skips: routeSkips(resolved) };
    }
    const why = resolved.route
      ? "its route is direct, which isn't wired here"
      : skippedText(resolved.skipped);
    throw new DomainError(
      "no_route",
      `no usable ${step} route in the ${resolved.tier} tier: ${why}`,
    );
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

  /** AI-847 (ADR-0307): file leases, taken when a build starts; null: none are kept. */
  protected fileLeases: FileLeases | null = null;

  /** Wired after construction, like the quota. */
  setFileLeases(leases: FileLeases | null): void {
    this.fileLeases = leases;
  }

  /** The project's live file leases; empty when none are kept. */
  async heldLeases(projectId: string): Promise<FileLease[]> {
    return this.fileLeases ? this.fileLeases.held(projectId) : [];
  }

  /**
   * AI-1401: the shared-files block for a refine or plan-epic prompt (`sharedFiles`): the
   * project's build tasks that ended in the last 90 days, at most 500 runs read (ADR-0191), and its
   * live leases. Empty when there is too little history or the reads fail: the task still starts.
   */
  protected async sharedFilesBlock(projectId: string): Promise<string[]> {
    try {
      const to = this.now();
      const from = new Date(to.getTime() - SHARED_FILES_DAYS * 24 * 60 * 60_000);
      const [{ runs }, leases] = await Promise.all([
        this.runs.listEndedBetween(
          projectId,
          from.toISOString(),
          to.toISOString(),
          SHARED_FILES_READ_MAX,
        ),
        this.heldLeases(projectId),
      ]);
      return sharedFilesLines(sharedFiles(runs, leases));
    } catch (err) {
      log("WARNING", "shared files unreadable", { project: projectId, error: String(err) });
      return [];
    }
  }

  /**
   * AI-1568: the regular sweep's half of lease release: drops the leases held by cancelled,
   * archived or Done tickets with no agent task in flight and no open PR, and returns their ticket
   * keys. At most `FILE_LEASES_MAX` tickets are read. Never throws: a failed read is logged and
   * the next sweep tries again.
   */
  async releaseClosedLeases(projectId: string): Promise<string[]> {
    const released: string[] = [];
    try {
      for (const { ticketId, ticketKey } of await this.heldLeases(projectId)) {
        const ticket = await this.tracker.getTicket(projectId, ticketId);
        if (!ticket) continue;
        if (!ticket.archived && ticket.stage !== "done" && ticket.stage !== "cancelled") continue;
        if (hasOpenPullRequest(await this.tracker.listEvents(projectId, ticketId))) continue;
        // Read last, so a task started meanwhile keeps its lease.
        const active = await this.runs.listActive(projectId);
        if (active.some((r) => r.ticketId === ticketId)) continue;
        if (!(await this.fileLeases?.release(projectId, ticketId))) continue;
        released.push(ticketKey);
        log("INFO", "file lease released: its ticket is closed", { projectId, ticketId });
      }
    } catch (err) {
      log("ERROR", "closed tickets' file leases not released", { projectId, error: String(err) });
    }
    return released;
  }

  /**
   * AI-847: a build that ended without opening a PR (failed, cancelled, or succeeded with none)
   * releases its ticket's file lease, unless another build of the ticket is in flight (the
   * watchdog's retry starts before this runs) or the ticket's PR is still open (it waits in Ready
   * for review, or a rework runs In progress): its merge or close releases the lease. Logs, never throws: a lease left
   * behind expires (`FILE_LEASE_MAX_AGE_MS`).
   */
  protected async releaseLease(run: Run): Promise<void> {
    if (!this.fileLeases || run.step !== "build") return;
    if (run.status === "succeeded" && run.links.pullRequest) return;
    const ticketId = run.ticketId;
    if (!ticketId || run.evalCase) return;
    try {
      const active = await this.runs.listActive(run.projectId);
      if (active.some((r) => r.id !== run.id && r.ticketId === ticketId && r.step === "build")) {
        return;
      }
      const ticket = await this.tracker.getTicket(run.projectId, ticketId);
      // An open PR keeps the lease whatever the stage: a rework runs In progress with its PR open.
      if (ticket?.stage === "ready_for_review") return;
      if (ticket && hasOpenPullRequest(await this.tracker.listEvents(run.projectId, ticketId))) {
        return;
      }
      if (await this.fileLeases.release(run.projectId, ticketId)) {
        log("INFO", "file lease released: build ended without a PR", {
          runId: run.id,
          ticketId,
        });
      }
    } catch (err) {
      log("ERROR", "file lease not released", { runId: run.id, error: String(err) });
    }
  }

  /** Lets the next waiting ticket start (the refine dispatcher); logs, never throws. */
  protected async runEnded(run: Run): Promise<void> {
    await this.releaseLease(run);
    // AI-700: an ended eval task moves its eval run on (the next case, or the end).
    if (run.evalCase && this.taskEvals) {
      await this.taskEvals.ended(run).catch((err: unknown) =>
        log("ERROR", "eval run didn't move on after its task ended", {
          runId: run.id,
          error: String(err),
        }),
      );
    }
    // AI-188: a post-deploy check that ended without a verdict leaves its deployment waiting again, so
    // the retry below starts another (each ticket in at most MAX_VERIFY_TASKS_PER_TICKET).
    if (run.step === "verify" && this.verifyResults) await this.verifyResults.ended(run);
    if (!this.onRunEnded) return;
    await this.onRunEnded(run.projectId).catch((err: unknown) =>
      log("ERROR", "next run after a run ended failed", { runId: run.id, error: String(err) }),
    );
  }

  /**
   * The check commands a task of the project runs (AI-685, ADR-0446): its own, else those detected
   * from its repo's root files (read at most once a day and stored on the project, so the run
   * context reads the same list), else the default. A failed store is logged and the task starts
   * with the stored list, the one the run context reads at claim, so prompt and executor agree.
   */
  protected async checksAtStart(project: Project, step: RunStep): Promise<string[]> {
    // Only editing tasks run checks; a refine or review start reads nothing.
    if (!this.codeHost || !EDITING_STEPS.has(step)) return checkCommandsOf(project);
    const detected = await detectChecks(this.codeHost, project, this.now(), log);
    if (!detected) return checkCommandsOf(project);
    try {
      await this.tracker.updateProject(project.id, { detectedChecks: detected });
    } catch (err) {
      log("WARNING", "detected agent checks not stored; the stored checks run", {
        projectId: project.id,
        error: String(err),
      });
      return checkCommandsOf(project);
    }
    return checkCommandsOf({ ...project, detectedChecks: detected });
  }

  /** AI-1529: the default branch's tip; null when it can't be read, and the task starts. */
  protected async mainShaNow(repo: string): Promise<string | null> {
    try {
      const info = await this.codeHost?.getRepo(repo);
      return (info && (await this.codeHost?.branchSha?.(repo, info.defaultBranch))) ?? null;
    } catch (err) {
      log("WARNING", "main's tip not read; the agent task starts without it", {
        repo,
        error: String(err),
      });
      return null;
    }
  }

  /** A doc on the repo's default branch; missing or unreadable: null, and the task starts. */
  protected async readRepoDoc(
    projectId: string,
    repo: string,
    path: string,
    name = path,
  ): Promise<string | null> {
    if (!this.codeHost) return null;
    try {
      const info = await this.codeHost.getRepo(repo);
      return info ? await this.codeHost.readFile(repo, path, info.defaultBranch) : null;
    } catch (err) {
      log("WARNING", `${name} not read; the agent task starts without it`, {
        projectId,
        repo,
        error: String(err),
      });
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
      if (run.runnerRestart) {
        await this.watchdog.scheduleCheck({
          kind: "run_deadline",
          runId: run.id,
          at: run.deadline,
        });
      } else await this.watchdog.schedule({ runId: run.id, at: run.deadline });
    } catch (err) {
      // The run still works; without its check a lost report leaves it `running` (it stops
      // blocking new runs at the deadline, see inFlight).
      log("ERROR", "watchdog check not queued", { runId: run.id, error: String(err) });
    }
  }

  /** AI-1495: queues the next look at the run's agent job. Throws when the queue does. */
  protected async queueRunnerCheck(runId: string, inMs = RUNNER_CHECK_MS): Promise<void> {
    const at = new Date(this.now().getTime() + inMs).toISOString();
    await this.watchdog?.scheduleCheck({ kind: "runner", runId, at });
  }

  /**
   * AI-1495: starts the looks at a dispatched run's agent job, with one queued far ahead that
   * picks them up again if one is lost. Either alone finds a stuck job, so one refused by the
   * queue is only logged. With none queued, nothing would clear the wait, so the run shows as
   * before. Never throws.
   */
  protected async watchRunner(run: Run): Promise<void> {
    if (!run.runnerWaitSince) return;
    let watched = false;
    for (const inMs of [RUNNER_CHECK_MS, RUNNER_BACKUP_CHECK_MS]) {
      try {
        await this.queueRunnerCheck(run.id, inMs);
        watched = true;
      } catch (err) {
        log("ERROR", "runner check not queued", { runId: run.id, inMs, error: String(err) });
      }
    }
    if (watched) return;
    await this.runs
      .update(run.id, { runnerWaitSince: null }, ACTIVE_RUN_STATUSES)
      .catch((err: unknown) =>
        log("ERROR", "runner wait not cleared", { runId: run.id, error: String(err) }),
      );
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
          runnerWaitSince: r.runnerWaitSince,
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
   * AI-1365: a queued run that lost a start race to an older task on its ticket, or to the cap,
   * ends cancelled: a duplicate start, not a failure, so it counts as no failed task and flags
   * nothing. Logs (doesn't throw) if the write fails.
   */
  protected async dropDuplicate(runId: string): Promise<void> {
    await this.runs
      .update(
        runId,
        { status: "cancelled", endedAt: this.now().toISOString(), error: DUPLICATE_START },
        ["queued"],
      )
      .catch((e: unknown) =>
        log("ERROR", "couldn't end the duplicate run", { runId, error: String(e) }),
      );
  }

  /**
   * The run, if `caller` is the executor run it was dispatched as; `forbidden` otherwise.
   */
  protected async requireCaller(runId: string, caller: RunCaller): Promise<Run> {
    const run = await this.runs.get(runId);
    if (!run) throw notFound("run", runId);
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
