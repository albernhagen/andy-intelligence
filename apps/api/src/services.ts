import type { OpenAPIHono } from "@hono/zod-openapi";
import { ClaudeCodeActionsExecutor, PLATFORM_REPO } from "@andy/github";
import {
  RefineChats,
  autopilotPassSoon,
  dispatchSoon,
  MilestoneService,
  BuildDispatcher,
  SyncRuns,
  CiFixRuns,
  FreshBuilds,
  AutopilotFreshBuild,
  AutopilotDeployFix,
  MergeHoldReader,
  CriticalNotices,
  criticalNotices,
  MainCheckReruns,
  MainFixes,
  DeployFixes,
  UnownedPullRequests,
  PlatformFixes,
  type MergeQueue,
  MergeQueueWithUpdateFixes,
  QueueUpdateFixes,
  ProjectService,
  RefineDispatcher,
  RunService,
  ConfigProposals,
  Autopilot,
  AutopilotDrafts,
  AutopilotTasks,
  AutopilotRoutine,
  AutopilotAnswers,
  AUTOPILOT_ACTOR,
  AutopilotEpicSync,
  AutopilotReviewFiling,
  ApplyRecommended,
  MergeAll,
  NeedsYouBatch,
  pullRequestRef,
  isRoutineKind,
  ConfigRevert,
  DigestReader,
  DispatchFactsReader,
  DigestSummaryResults,
  DigestSummaryService,
  subscriptionQuotaLevels,
  CLAUDE_SUB_THRESHOLDS,
  QuotaClearer,
  lowestThresholds,
  ArchitectureSeedService,
  SectionEditService,
  SectionService,
  FirstFillService,
  BriefService,
  AutoPlan,
  AutoPlanRefused,
  DomainError,
  EpicBreakdownService,
  PlanChangeService,
  SystemReviewService,
  WeeklyReviewService,
  ImproveService,
  SystemReviewAlertsReader,
  NewWorkSortService,
  SystemReviewSummaryService,
  SystemReviewsPage,
  ImproveRunsPage,
  TaskEvalService,
  reportingOnly,
  weeklyRegressionFiler,
  WEEKLY_REVIEW_KINDS,
  architectureReviewKind,
  EslintLayersService,
  mergedPrAuditKind,
  productReviewKind,
  ProjectTaskResults,
  TicketService,
  WaitingMergesReader,
  PrWaitReader,
  InFlightViewReader,
  MergeEvidenceReader,
  DependencyAlertsReader,
  DependencyBumps,
  CatchUps,
  WhatsNewReader,
  whatChangedOf,
  ReleaseReader,
  ReleaseService,
  DailyDigest,
  EmailNotifications,
  wakeAfterRunEnd,
  startNextAgentTask,
  notifyOnNeedsYou,
  syncEpicStages,
  ProjectReadCache,
  TicketSnapshots,
  listFromSnapshots,
  VerifyingChecks,
  VerificationService,
  VerifyResults,
  type VerifyTickets,
  ProjectTickets,
  RoutingSettings,
  GlobalSpendCaps,
  ModelCatalogService,
  SpendAlerts,
  SpendGate,
  NO_PRICES,
  withClaudeApiPrices,
  BoardReader,
  WorkReader,
  DashboardReader,
  DoraReader,
  RoadmapReader,
  CostEstimates,
  bumpAllOnWrite,
  bumpOnWrite,
  recordCostsOnRunEnd,
  recordDaysOnRunEnd,
  DashboardRunDays,
  DashboardStageMoves,
  PrOutcomes,
  TaskEvalCandidates,
  ChangeRecords,
  ChangeFollowUps,
  TicketCosts,
  AdrNumbers,
  FileLeases,
  BaselineConfigService,
  autopilotDigest,
  needsYouWeekOnMonday,
  NeedsYouWeekly,
} from "@andy/domain";
import {
  RELEASE_NOTE_LIST_MAX,
  InMemoryBaselineConfigStore,
  InMemoryAutopilotLog,
  InMemoryMergeQueueStore,
  InMemoryFileLeaseStore,
  type BaselineConfigStore,
  type AutopilotLog,
  InMemoryTicketCostStore,
  InMemoryDashboardDayStore,
  InMemoryItemChatStore,
  InMemoryStageMoveStore,
  DIGEST_TIME_ZONE,
  type Ticket,
} from "@andy/contracts";
import type { AppDeps } from "./app";
import type { AuthEnv } from "./auth";
import { noReviewFindings } from "./config-proposals";
import { ConnectedCodeHost, GitHubConnection, gitHubCodeHost } from "./github/connection";
import { gitHubLimit } from "./github/call-meter";
import { BaselineSettingsService } from "./github/baseline-settings";
import {
  BEFORE_MERGE_DEADLINE_MS,
  ROLLOUT_DEADLINE_MS,
  SettingsRollout,
} from "./github/settings-rollout";
import type { SettingsRetry } from "./github/settings-retry";
import { BASELINE_REF, BASELINE_SOURCE, BaselineProposer } from "./github/registration";
import { CodeHostCatchUpSource } from "./catch-ups";
import { ChatService } from "./chat-service";
import { SectionChatService } from "./section-chat-service";
import { ItemChatService } from "./chat-item-service";
import { ChatActionCatalog } from "./chat-actions";
import { chatReadTools } from "./chat-read-tools";
import { chatSortTurn } from "./new-work";
import { EpicDraftService } from "./epic-draft-service";
import { PlanChangeDraftService } from "./plan-change-draft-service";
import { RefineChatService } from "./refine-chat-service";
import { baselineDeviationsAudience } from "./github/baseline-deviations";
import { systemReviewModelAudience } from "./github/system-review-model";
import { actionsTokenVerifier, type ActionsTokenVerifier } from "./github/token";
import type { ToolServices } from "./mcp/tools";
import { measureReads, meterReads } from "./read-meter";
import { PullRequestMerger } from "./merge";
import { SetupChecklistReader } from "./setup";
import { BaselineDriftService } from "./github/baseline-drift";
import { liveMainRed } from "./github/update-failures";
import { BUNDLED_BASELINE_CATALOG } from "./baseline-config";
import { NextActionsReader } from "./next-actions";
import { OnboardingReader } from "./onboarding";
import { RepoChoicesReader } from "./github/repo-choices";
import { SpendSettingsService } from "./spend";
import { ProjectLogoService } from "./project-logos";
import { chatSummaryWriter } from "./system-review-summary";
import { CriticalBlockersReader } from "./critical-blockers";
import { readDigestItems, type DigestSources } from "./notify-digest";
import { decisionsOf, readWaiting } from "./waiting-counts";

/**
 * The domain services every route module and MCP tool share, built once per app (one
 * TicketService for REST, MCP and webhooks: all get the same ticket rules). Field names match
 * `ToolDeps`, so the MCP endpoint takes this object as it is. A new service is one field here
 * (and in `ToolDeps` when tools use it); its routes and tools register from their own modules
 * (AI-145).
 */
export interface Services extends Required<ToolServices> {
  /** The app's deps; `tracker` writes through the email hook when email is configured. */
  deps: AppDeps;
  now: () => Date;
  connection: GitHubConnection | null;
  syncer: SyncRuns;
  /** AI-654: platform fix tickets; AI-988: the stall repair files its fixes through it. */
  platformFixes: PlatformFixes;
  /** Fix runs for agent PRs whose required checks failed (AI-443, ADR-0178). */
  fixer: CiFixRuns;
  /** AI-726 (ADR-0251): a failed deploy on main files its fix ticket; null without GitHub. */
  deployFixes: DeployFixes | null;
  /** AI-730 (ADR-0253): PRs no ticket owns get a fix or an owner ticket; null without GitHub. */
  unownedPrs: UnownedPullRequests | null;
  /** The merge queue per repo (AI-110), shared by the gate and `merge_pr`; null without GitHub. */
  mergeQueue: MergeQueue | null;
  /** File leases (AI-847, ADR-0307): released when a ticket's PR merges or closes. */
  fileLeases: FileLeases;
  /** AI-866: close a PR and build fresh; AI-1065: the repair ladder's third step. */
  freshBuilds: FreshBuilds;
  /** Per-project baseline configs (AI-582, ADR-0217): read by drift, update PRs and rollout. */
  baselineConfigs: BaselineConfigStore;
  /** AI-966: where a settings apply GitHub's API limit stopped queues its retry. */
  settingsRetry: SettingsRetry;
  /** AI-1141: the queued source ruleset check; null without the GitHub App. */
  sourceRuleset: ((pr: { number: number; mergeSha: string }) => Promise<unknown>) | null;
  dispatchNext: (projectId: string, wakeWaiters?: boolean) => Promise<unknown>;
  /** The Actions OIDC verifier for CI callbacks; null without the GitHub App. */
  verifyActionsToken: ActionsTokenVerifier | null;
  /**
   * The same verifier for `GET /github/baseline-deviations` (AI-627), with that route's own
   * audience, so its token can't get a repo token at `/github/token` nor the reverse.
   */
  verifyBaselineDeviationsToken: ActionsTokenVerifier | null;
  /** The same verifier for `GET /github/system-review-model` (AI-1046), with its own audience. */
  verifySystemReviewModelToken: ActionsTokenVerifier | null;
  /** Unchanged board and ticket-list polls served per project version (AI-222); null without versions. */
  readCache: ProjectReadCache | null;
  /** Chat turns with Claude (AI-423); null without a spend ledger or chat model. */
  chat: ChatService | null;
  /** The New dialog's sort (AI-916): falls back to a ticket without chat. */
  newWork: NewWorkSortService;
  snapshots: TicketSnapshots | null;
  /** The 2-hour Verifying check (AI-181), delivered by the watchdog queue. */
  verifying: VerifyingChecks;
  /** AI-188: starts verify tasks on deploys and retries waiting ones; null without deployments. */
  verification: VerificationService | null;
  /** AI-558: dependency alerts without the bump-starting read (AI-518), for the daily digest. */
  dependencyAlertsReadOnly: DependencyAlertsReader;
  /** The system review record (AI-583, ADR-0218); null without its store or milestones. */
  systemReviews: SystemReviewService | null;
  /** Weekly system reviews (AI-588, ADR-0221); null without the record's store. */
  weeklyReviews: WeeklyReviewService | null;
  /** The weekly Improve task (AI-1117, ADR-0520); null without the Improve run store. */
  improve: ImproveService | null;
  /** The Reviews page and its finding decisions (AI-584); null without the record's store. */
  systemReviewsPage: SystemReviewsPage | null;
  /** Stale, failed and long-open review rows in Needs-you (AI-591); null without the record. */
  systemReviewAlerts: SystemReviewAlertsReader | null;
  /** Halting blockers with no row of their own (AI-901, ADR-0299): held repos, quota paused. */
  criticalBlockers: CriticalBlockersReader;
  /** AI-901: the at-once email for blockers that stop all work; null while email is off. */
  criticalNotices: CriticalNotices | null;
  /** Weekly summaries (AI-593); null without the record, its summary store or chat. */
  systemReviewSummaries: SystemReviewSummaryService | null;
  /** AI-626: each PR's failed checks and merge, for the dashboards; null without GitHub. */
  prOutcomes: PrOutcomes | null;
  /** AI-944: eval cases from fixed failures; null without GitHub or the task eval store. */
  evalCandidates: TaskEvalCandidates | null;
  /** AI-941 (ADR-0507): change records and their verdict pass; null without the store. */
  changeRecords: ChangeRecords | null;
  /** AI-718 (ADR-0258): Autopilot on failed tasks after a deploy or a commit on main; null without Autopilot. */
  autopilotTasks: AutopilotTasks | null;
  /** AI-720 (ADR-0268): Autopilot on waiting epic breakdowns; null without Autopilot. */
  autopilotDrafts: AutopilotDrafts | null;
  /** AI-721: the Autopilot log every slice writes, for "Why you" and the digests. */
  autopilotLog: AutopilotLog;
  /** Task evals (AI-700, ADR-0245); null without their store. */
  taskEvals: TaskEvalService | null;
}

/** A module's routes: registered from its own file and listed once in `public-routes.ts` or `api-routes.ts`. */
export type RouteModule = (app: OpenAPIHono<AuthEnv>, services: Services) => void;

/** The platform's own project (andy-intelligence): platform feedback is filed here (AI-567). */
export const PLATFORM_PROJECT_ID = "ai";

/**
 * Each metered store's read methods (AI-315), listed so a write is never counted and a new read
 * isn't missed. Production counts every read at the Firestore SDK instead (AI-710,
 * `readsCountedAtSource`); these lists meter the in-memory stores tests and local dev use: `read-meter.test.ts` checks the lists against every store's methods.
 */
export const METERED_READS = {
  tracker: [
    "getProject",
    "listProjects",
    "getTicket",
    "listTickets",
    "listTicketsChangedSince",
    "getTicketByKey",
    "countByStage",
    "countChildrenByStage",
    "listEvents",
    "getLatestPullRequest",
    "listStageChanges",
    "getQuestion",
    "listQuestions",
  ],
  runs: ["get", "listForTicket", "listActive", "listEndedBetween"],
  configChanges: [
    "get",
    "listForProject",
    "listGlobal",
    "listPending",
    "latestDecision",
    "getLookupCursor",
    "listRouted",
    "listAcceptedForPullRequest",
    "listForImprove",
  ],
  reviewFindings: ["recent", "forPull"],
  releaseNotes: ["get", "listForProject"],
  milestones: ["list", "get"],
  systemReviews: ["get", "list"],
  changeRecords: ["get", "listDue", "listForSource"],
  improveRuns: ["get", "list"],
  taskEvals: [
    "get",
    "listRecent",
    "getCandidate",
    "listCandidates",
    "listActiveCandidates",
    "listWaitingCandidates",
  ],
  systemReviewSummaries: ["get", "list"],
  quota: ["latest", "clearsSince"],
  deployments: ["get", "list", "latestGood"],
  releaseRequests: ["get", "list"],
  routing: ["getGlobal", "getProject"],
  spendLedger: ["get", "totals", "totalsByProvider"],
  spendCapsStore: ["getGlobal"],
  modelCatalogStore: ["get"],
  ticketCosts: ["list", "listUpdatedSince", "getBuild"],
  dashboardDays: ["list"],
  codeHostCallDays: ["list"],
  stageMoves: ["get"],
  ticketSnapshots: ["get"],
  prOutcomes: ["listMergedBetween", "listLatestMerged"],
  projectLogos: ["get"],
  spendNotices: ["get"],
  dependencyBumps: ["get"],
  catchUps: ["get"],
  autopilotLog: ["get"],
  itemChats: ["get"],
  projectVersions: ["get"],
  mergeQueues: ["get"],
  fileLeases: ["get"],
} satisfies { [K in keyof AppDeps]?: readonly (keyof NonNullable<AppDeps[K]> & string)[] };

/**
 * The writes that change what a cached all-projects view shows (AI-708: the roadmap, the
 * config-change lists), per store: each moves the all-projects counter. `read-meter.test.ts`
 * checks every method of these stores is a read, listed here, or in `NOT_SHOWN_WRITES`, so a new
 * write can't be left out unseen.
 */
export const ALL_PROJECTS_WRITES = {
  milestones: ["create", "replace"],
  epicBreakdowns: ["put"],
  configChanges: [
    "createPending",
    "decide",
    "appendReason",
    "refreshDiff",
    "setPrOpening",
    "setScope",
    "route",
    "attachTicket",
    "unroute",
    "reopen",
  ],
} as const satisfies { [K in keyof AppDeps]?: readonly (keyof NonNullable<AppDeps[K]> & string)[] };

/**
 * Writes of those stores that no cached view shows: a sweep's cursor, a day's feedback count,
 * the settings change log (applied changes, never in the pending or routed lists), and the
 * repeated problems waiting for Improve (AI-1118: no screen lists them).
 */
export const NOT_SHOWN_WRITES: Partial<Record<keyof typeof ALL_PROJECTS_WRITES, string[]>> = {
  configChanges: [
    "setLookupCursor",
    "takeFeedbackSlot",
    "append",
    "markReverted",
    "recordForImprove",
    "takeForImprove",
  ],
};

/** `deps` with each store's reads counted per request and per dispatch (AI-315). */
function metered(deps: AppDeps): AppDeps {
  if (deps.readsCountedAtSource) return deps;
  const out: Record<string, unknown> = { ...deps };
  for (const [key, reads] of Object.entries(METERED_READS)) {
    const store = deps[key as keyof typeof METERED_READS];
    if (store) out[key] = meterReads(store, reads as never);
  }
  return out as unknown as AppDeps;
}

export function createServices(raw: AppDeps): Services {
  const input = metered(raw);
  // AI-77: with email configured, every service below writes through the tracker's email hook.
  const email = input.email
    ? new EmailNotifications({ tracker: input.tracker, ...input.email })
    : null;
  const notified = email
    ? { ...input, tracker: notifyOnNeedsYou(input.tracker, (t) => email.ticketNeedsYou(t)) }
    : input;
  // AI-222: every write bumps its project's counter, so cached board and list reads stay fresh.
  // AI-455: each write that ends a ticket's agent task rewrites the ticket's stored cost
  // totals, before the bump below, so a reader woken by the bump sees them.
  const ticketCosts = new TicketCosts(
    notified.ticketCosts ?? new InMemoryTicketCostStore(),
    notified.runs,
  );
  // AI-624: each write that ends a task, or changes an ended task's figures, rewrites its day's
  // stored dashboard figures. Sizes come through the ticket snapshots, set up further down.
  const ticketsFor: { list: (projectId: string) => Promise<readonly Ticket[]> } = {
    list: (projectId) => notified.tracker.listTickets(projectId),
  };
  const dashboardDays = new DashboardRunDays(
    notified.dashboardDays ?? new InMemoryDashboardDayStore(),
    notified.runs,
    (projectId) => ticketsFor.list(projectId),
    undefined,
    notified.prOutcomes ?? null,
  );
  const costed = {
    ...notified,
    runs: recordDaysOnRunEnd(recordCostsOnRunEnd(notified.runs, ticketCosts), dashboardDays),
  };
  const versions = costed.projectVersions;
  // AI-708: the other stores the cached roadmap and config-change list read move the
  // all-projects counter on each write.
  const bumped = versions
    ? {
        ...costed,
        ...bumpOnWrite(costed.tracker, costed.runs, versions),
        milestones:
          costed.milestones &&
          bumpAllOnWrite(costed.milestones, ALL_PROJECTS_WRITES.milestones, versions),
        epicBreakdowns:
          costed.epicBreakdowns &&
          bumpAllOnWrite(costed.epicBreakdowns, ALL_PROJECTS_WRITES.epicBreakdowns, versions),
        configChanges:
          costed.configChanges &&
          bumpAllOnWrite(costed.configChanges, ALL_PROJECTS_WRITES.configChanges, versions),
      }
    : costed;
  // ADR-0164: every ticket write keeps its epic's stage in step; the epic's write bumps too.
  // AI-865: a sync that still fails after its retries is Autopilot's to press once (set below).
  const epicSyncFlagged: {
    press: ((projectId: string, epicId: string) => Promise<unknown>) | null;
  } = { press: null };
  // AI-857 (ADR-0352): an epic whose last ticket merged starts the integrator (set below).
  const epicMerged: { start: ((epic: Ticket) => Promise<unknown>) | null } = { start: null };
  const synced = {
    ...bumped,
    tracker: syncEpicStages(bumped.tracker, undefined, {
      onFlagged: async (projectId, epicId) => {
        await epicSyncFlagged.press?.(projectId, epicId);
      },
      onAllMerged: async (epic) => {
        await epicMerged.start?.(epic);
      },
    }),
  };
  const readCache = versions ? new ProjectReadCache(versions) : null;
  // AI-317: the board and ticket list refresh from changed tickets, not the whole project.
  // AI-903: a new instance starts from the stored snapshots instead of reading every ticket.
  const snapshots = readCache
    ? new TicketSnapshots(synced.tracker, Date.now, input.ticketSnapshots ?? null)
    : null;
  // AI-318: the readers that need every ticket read them through the same snapshots.
  const tickets = new ProjectTickets(synced.tracker, versions ?? null, snapshots);
  ticketsFor.list = (projectId) => tickets.list(projectId);
  // AI-813: every other reader's full ticket lists come from the same snapshots too.
  const deps = snapshots
    ? { ...synced, tracker: listFromSnapshots(synced.tracker, tickets) }
    : synced;
  // Board reads served through the read cache: board polls, work lists and roadmaps (ADR-0126).
  const board = new BoardReader(synced.tracker, deps.runs, readCache, snapshots, ticketCosts);

  const github = deps.github;
  const now = github?.now ?? (() => new Date());
  // AI-276: the global spend caps, read by project cap checks, the spend gate and the settings.
  const globalSpendCaps = new GlobalSpendCaps(
    deps.spendCapsStore ?? null,
    deps.configChanges ?? null,
    now,
  );
  // AI-477: the model catalog, read by chat, the spend gate and run costs; the weekly refresh
  // moves its aliases.
  const modelCatalog = new ModelCatalogService(
    deps.modelCatalogStore ?? null,
    deps.configChanges ?? null,
    now,
  );
  const catalogNow = () => modelCatalog.catalog();
  const connection = github
    ? new GitHubConnection(github.connections, github.codeHostFor ?? gitHubCodeHost, () =>
        now().getTime(),
      )
    : null;

  // Runs dispatch through the GitHub App; without it, starting a run is refused (503).
  // The dispatchers start the next waiting run after each report or watchdog end, ticket
  // create, last answer, move to Ready and switch turned on: a build first (ADR-0063, projects
  // with autoBuild), else a refine (ADR-0054). Projects waiting on the global cap go first,
  // then builds start up to the caps (ADR-0079). `next` and `wakeGlobalCapWaiters` never throw.
  // When a run ends at the global cap, `wakeAfterRunEnd` offers the slot to other projects in
  // `dispatchOrder` (AI-91), syncs and refines too, until it's taken; the freeing project goes last.
  // AI-741: first-fill results are stored by the first-fill service, built below.
  const fillsLater: Pick<FirstFillService, "applyRun"> = {
    applyRun: (run, output) => {
      if (!firstFill) throw new Error("first fills need GitHub");
      return firstFill.applyRun(run, output);
    },
  };
  const projectTasks: ProjectTaskResults = new ProjectTaskResults(fillsLater);
  // AI-383: plan-epic tasks are checked, prompted and stored by the breakdown service, built
  // below with the ticket and milestone services; null without a breakdown or milestone store.
  const epicTasks: Pick<EpicBreakdownService, "prepareTask" | "applyRun"> | null =
    deps.epicBreakdowns && deps.milestones
      ? {
          prepareTask: (project, epicRef, repo) => breakdowns!.prepareTask(project, epicRef, repo),
          applyRun: (run, output) => breakdowns!.applyRun(run, output),
        }
      : null;
  // AI-323: stores and fails digest summaries from summarize runs' reports and ends.
  const summaryResults =
    deps.digestSummaries && deps.releaseNotes
      ? new DigestSummaryResults(deps.digestSummaries, now)
      : null;
  // AI-188: verify verdicts move their tickets through the ticket service, built further down.
  const verifyTickets: VerifyTickets = {
    move: (projectId, ticketId, to, actor, opts): Promise<Ticket> =>
      service.move(projectId, ticketId, to, actor, opts),
    flag: (projectId, ticketId, actor, why): Promise<Ticket> =>
      service.flag(projectId, ticketId, actor, why),
    unflag: (projectId, ticketId, actor): Promise<Ticket> =>
      service.unflag(projectId, ticketId, actor),
  };
  const verifyResults: VerifyResults | null = deps.deployments
    ? new VerifyResults(deps.tracker, verifyTickets, deps.deployments, now)
    : null;
  // AI-257: spend notices (80% of a cap, a stop) go to the Needs-you email when it is on, else
  // to the logs; their dedupe and daily cap live in the stored notice ledger.
  const spendAlerts = deps.spendNotices
    ? new SpendAlerts({
        tracker: deps.tracker,
        ledger: deps.spendNotices,
        notifier: deps.email?.notifier ?? null,
        appUrl:
          deps.email?.appUrl ??
          (deps.publicHost ? `https://${deps.publicHost}` : "http://localhost"),
        now,
      })
    : null;
  // AI-248: prices only for the Claude API chat models (AI-423), so the gate refuses every other
  // pay_per_use start. Caps: the defaults, narrowed by the project's own (AI-249).
  const spendPrices = withClaudeApiPrices(NO_PRICES, catalogNow);
  const spendGate = deps.spendLedger
    ? new SpendGate(
        deps.spendLedger,
        spendPrices,
        async (id) => ({
          // Unreadable global caps throw here, and the gate starts no paid task (fail closed).
          global: await globalSpendCaps.caps(),
          project: (await deps.tracker.getProject(id))?.spendCaps ?? null,
        }),
        now,
        spendAlerts ? (event) => spendAlerts.handle(event) : null,
      )
    : null;
  // AI-423: chat turns on the Claude API, off until the provider is on and the key exists.
  const chat =
    spendGate && deps.chatModel
      ? new ChatService(
          deps.runs,
          deps.chatModel,
          spendGate,
          spendPrices,
          deps.routing ?? null,
          now,
          catalogNow,
        )
      : null;
  // AI-1117: the weekly Improve task; it starts through `runs`, which hands its result back.
  const improve: ImproveService | null = deps.improveRuns
    ? new ImproveService({
        tracker: deps.tracker,
        store: deps.improveRuns,
        runs: deps.runs,
        reviews: deps.systemReviews ?? null,
        start: (projectId, prompt) => runs.requestImprove(projectId, prompt),
        now,
        platformRepo: PLATFORM_REPO,
      })
    : null;
  // AI-1119: Improve runs under Insights and in MCP, read from the same store.
  const improveRunsPage: ImproveRunsPage | null = deps.improveRuns
    ? new ImproveRunsPage(deps.improveRuns, deps.tracker)
    : null;
  // AI-588: weekly system reviews; their tasks start through `runs`, their results land in the
  // system review record. Null without the record's store.
  const weeklyReviews: WeeklyReviewService | null = deps.systemReviews
    ? new WeeklyReviewService({
        tracker: deps.tracker,
        store: deps.systemReviews,
        runs: deps.runs,
        start: (projectId, type, prompt) => runs.requestWeeklyReview(projectId, type, prompt),
        // AI-770: milestones that finished since the type's previous run are named in its prompt.
        milestones: deps.milestones ?? null,
        queue: deps.watchdog?.queue ?? null,
        now,
        // AI-778: findings that name a drifted section propose its fix as a pending change.
        sections: { propose: (p, id, md) => sectionEdits.propose(p, id, md) },
        // AI-1068: each merged-PR audit finding becomes a ticket in Ideas (the page is built below,
        // before any task can report).
        fileFinding: (run, findingId) => {
          if (!systemReviewsPage) throw new Error("the Reviews page isn't wired");
          const actor =
            run.source.kind === "weekly_review" && run.source.runId
              ? (`agent:${run.source.runId}` as const)
              : ("system" as const);
          return systemReviewsPage.fileFinding(run, findingId, actor);
        },
        // AI-828: an architecture review's proposed ESLint layers open as a PR by the App.
        layers: new EslintLayersService(
          deps.tracker,
          connection ? new ConnectedCodeHost(connection) : null,
          now,
        ),
        // AI-590: product reads the merged brief (the brief service is built below), the
        // milestones and the week's release notes.
        kinds: {
          ...WEEKLY_REVIEW_KINDS,
          // AI-1034: architecture sums the week's release notes into net code lines per package.
          architecture: architectureReviewKind({ notes: deps.releaseNotes ?? null, now }),
          // AI-1068: the merged-PR audit samples the week's merged PRs from the release notes.
          audit: mergedPrAuditKind({
            notes: deps.releaseNotes ?? null,
            tickets: deps.tracker,
            now,
          }),
          product: productReviewKind({
            brief: { merged: (projectId) => brief.merged(projectId) },
            milestones: deps.milestones ?? null,
            notes: deps.releaseNotes ?? null,
            now,
          }),
        },
      })
    : null;
  const runs: RunService = new RunService(
    deps.tracker,
    deps.runs,
    connection ? new ClaudeCodeActionsExecutor(new ConnectedCodeHost(connection)) : null,
    now,
    deps.watchdog?.queue ?? null,
    async (projectId) => runEnded(projectId),
    connection ? new ConnectedCodeHost(connection) : null,
    deps.routing ?? null,
    spendGate,
    projectTasks,
    summaryResults,
    epicTasks,
    verifyResults,
    catalogNow,
    weeklyReviews,
  );
  epicMerged.start = (epic) => runs.integrateEpic(epic.projectId, epic.id);
  runs.setImprove(improve); // AI-1117: the Improve task's results
  const refiner = new RefineDispatcher(deps.tracker, deps.runs, runs, now, deps.milestones ?? null);
  const builder = new BuildDispatcher(
    deps.tracker,
    deps.runs,
    runs,
    now,
    deps.quota ?? null,
    deps.milestones ?? null,
  );
  // AI-72 (ADR-0083): queued sync runs go first, so open PRs catch up with main before new work.
  const syncer = new SyncRuns(
    deps.tracker,
    deps.runs,
    runs,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
    deps.quota ?? null,
  );
  runs.setUpdateStarter(syncer); // AI-658: a `sync_cap` flag's button
  // AI-443 (ADR-0178): a fix run for an agent PR whose required checks failed; at most 2 per PR.
  const fixer = new CiFixRuns(
    deps.tracker,
    deps.runs,
    runs,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
    deps.quota ?? null,
  );
  // AI-110 (ADR-0150): one queue per process over the shared store, so every merge into a
  // default branch (the gate's and merge_pr's) is serialised per repo across instances.
  const mergeQueues = deps.mergeQueues ?? new InMemoryMergeQueueStore();
  // AI-615: the ticket service is built below; the fixer reads it when a fix is due.
  let ticketService: TicketService | null = null;
  const mergeQueue = connection
    ? // AI-852: a PR whose checks fail after a queue update goes back to its agent (the fixer).
      new MergeQueueWithUpdateFixes(
        new QueueUpdateFixes(deps.tracker, deps.runs, new ConnectedCodeHost(connection), fixer),
        mergeQueues,
        new ConnectedCodeHost(connection),
        now,
        undefined,
        // AI-595: a red main's failed checks are re-run once before the queue holds.
        new MainCheckReruns(new ConnectedCodeHost(connection), deps.tracker),
        // AI-615 (ADR-0225): a re-run that fails again files main's fix ticket and starts it.
        new MainFixes(
          new ConnectedCodeHost(connection),
          deps.tracker,
          () => ticketService,
          runs,
          now,
        ),
      )
    : null;
  // AI-726 (ADR-0251): a failed deploy on main files its fix like a red main (shared cap).
  const deployFixes = connection
    ? new DeployFixes(
        new ConnectedCodeHost(connection),
        deps.tracker,
        () => ticketService,
        runs,
        mergeQueues,
        now,
      )
    : null;
  // AI-730 (ADR-0253): bots' and ticket-less sessions' PRs get a fix task or an owner ticket.
  const unownedPrs = connection
    ? new UnownedPullRequests(
        new ConnectedCodeHost(connection),
        deps.tracker,
        () => ticketService,
        runs,
        syncer,
        now,
      )
    : null;
  // AI-220: MCP `merge_pr`, through the connected host with the gate's findings source.
  const merges = new PullRequestMerger(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    deps.reviewFindings ?? null,
    now,
    mergeQueue,
  ).resolveConflictsWith(syncer); // AI-853: a queued conflict goes to one agent task before Andy.
  // AI-992 (ADR-0485): the unowned PR sweep offers clean unowned PRs to the merge queue.
  unownedPrs?.offerWith((project, repo, n) => merges.offer(project, repo, n));
  // AI-382: repos held while their default branch is red, for the digest and MCP `status`.
  const mergeHolds = new MergeHoldReader(mergeQueues);
  const dispatchOnce = async (projectId: string, wakeWaiters: boolean) => {
    // AI-75 (ADR-0087): held gaps are asked first, as the question caps allow; no run needed.
    await refiner.askHeld(projectId);
    // AI-899 (ADR-0298): Andy's starts queued for a slot go first; never throws.
    const queued = await runs.startQueued(projectId);
    await syncer.next(projectId);
    // A fix that waited for a slot or for another run of its ticket (ADR-0178).
    await fixer.next(projectId);
    if (wakeWaiters) await builder.wakeGlobalCapWaiters(projectId);
    if (queued) return queued;
    // AI-1151: an urgent ticket's refine takes a free slot before any other ticket's build.
    return startNextAgentTask(projectId, { refiner, builder });
  };
  // AI-315: one line per dispatch event with the documents it read (also counted in its request).
  const dispatchNext = async (projectId: string, wakeWaiters = true) => {
    const { value, reads, collections } = await measureReads(
      () => dispatchOnce(projectId, wakeWaiters),
      "dispatch",
      projectId,
    );
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "dispatch reads",
        component: "read-meter",
        projectId,
        reads,
        ...(collections ? { collections } : {}),
      }),
    );
    return value;
  };
  // AI-1082, AI-1083: what a user's change uses to wake the build queue: queued, never inline.
  const wakeSoon = dispatchSoon(deps.watchdog?.queue ?? null, dispatchNext, now);
  // Built below, once Autopilot and the manual updates exist (AI-718).
  let autopilotTasks: AutopilotTasks | null = null;
  // AI-1083: Autopilot's pass after a user's save, queued; the inline fallback (no queue) reads
  // `autopilotTasks` when it runs.
  const autopilotPass = autopilotPassSoon(
    deps.watchdog?.queue ?? null,
    async (projectId) => autopilotTasks?.pass(projectId, null),
    now,
  );
  const runEnded = async (projectId: string) => {
    // AI-188: a freed slot may let a waiting verification start; it never throws.
    if (verification) await verification.retryWaiting();
    // AI-718: no-change builds end, and a restart that failed again says why; never throws.
    if (autopilotTasks) await autopilotTasks.pass(projectId, null);
    await wakeAfterRunEnd({
      freedBy: projectId,
      listProjects: () => deps.tracker.listProjects(),
      globalActive: async () => (await runs.activeCounts(projectId)).global,
      globalCap: () => runs.globalCapFor(projectId),
      // One project's failure must not keep the slot from the projects after it.
      dispatch: (id, wakeWaiters) =>
        dispatchNext(id, wakeWaiters).then(
          () => undefined,
          (err: unknown) =>
            console.error(
              JSON.stringify({
                severity: "ERROR",
                message: "dispatch after a run ended failed",
                projectId: id,
                error: String(err),
              }),
            ),
        ),
    });
    // AI-515: an ended agent task is new evidence: sweep for repeated problems, after the freed
    // slot is handed on (capped and time-boxed; never throws).
    await configProposals?.autoSweep(projectId);
  };
  // AI-181: a ticket entering Verifying queues its 2-hour Needs-you check on the watchdog queue.
  // AI-719: a Verifying flag whose only action is a move to Done is Autopilot's to settle now.
  const verifying = new VerifyingChecks(
    deps.tracker,
    deps.watchdog?.queue ?? null,
    now,
    async (projectId) => {
      if (autopilotTasks) await autopilotTasks.pass(projectId, null);
    },
    // AI-1012: a no-PR ticket in review with a task in flight is looked at again, not flagged.
    (projectId, ticketId) => runs.activeForTicket(projectId, ticketId),
  );
  const service = (ticketService = new TicketService(
    deps.tracker,
    runs,
    // AI-1082: a ticket change answers once saved; its build-queue tick runs on the queue.
    wakeSoon,
    now,
    deps.routing ?? null,
    tickets,
    // AI-1012: a hand or session move into Ready for review gets the no-PR check instead.
    (ticket) =>
      ticket.stage === "ready_for_review"
        ? verifying.enteredReview(ticket)
        : verifying.entered(ticket),
    // AI-481: answering an epic breakdown's last open decision redrafts it with the answers, as
    // the one who answered; a refusal (drafts used, a cap) leaves the Redraft button. AI-527:
    // directly on Claude when chat is on (the answer waits for it), else an agent task.
    async (question, actor) => {
      try {
        if (breakdowns && (await breakdowns.redraftDue(question))) {
          const result = epicDrafts
            ? await epicDrafts.draft(question.projectId, question.ticketId, actor)
            : await runs.requestEpicTask(question.projectId, question.ticketId, actor);
          if ("kind" in result && result.kind === "failed") throw new Error(result.reason);
        }
      } catch (err) {
        console.log(
          JSON.stringify({
            severity: "WARNING",
            message: "epic breakdown redraft not started",
            component: "epic-breakdown",
            questionId: question.id,
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
  ));
  // AI-654 (ADR-0237): a build the platform failed files a fix ticket in the platform's project
  // and waits on it; the fix reaching Done restarts the builds waiting on it. Every project.
  const platformFixes = new PlatformFixes(
    deps.tracker,
    () => ticketService,
    runs,
    deps.runs,
    PLATFORM_PROJECT_ID,
    now,
  );
  runs.setPlatformFixer(platformFixes);
  // AI-866: a `fix_cap` flag's button closes the PR and builds fresh from main, once per ticket.
  const freshBuilds = new FreshBuilds(
    deps.tracker,
    runs,
    connection ? new ConnectedCodeHost(connection) : null,
  );
  runs.setFreshBuilder(freshBuilds);
  runs.setProcedureSha(deps.platformSha ?? null);
  runs.setQuota(deps.quota ?? null);
  // AI-847 (ADR-0307): builds take file leases on their touches; merged or closed PRs release them.
  const fileLeases = new FileLeases(deps.fileLeases ?? new InMemoryFileLeaseStore(), now);
  runs.setFileLeases(fileLeases);
  // AI-1063: a `fix_cap` flag with the fresh build spent releases the ticket's lease.
  fixer.leases = fileLeases;
  // AI-982 (ADR-0481): leftover should-fix findings become follow-up tickets in Up next.
  fixer.deferrals = {
    create: (projectId, input) => service.create(projectId, input, "system", { upNext: true }),
    origin: deps.email?.appUrl ?? (deps.publicHost ? `https://${deps.publicHost}` : null),
  };
  // AI-917: starts wait (Andy's queue) while GitHub's API limit for the App is used up.
  runs.setGitHubLimit(() => gitHubLimit.limitedUntil());
  // AI-700 (ADR-0245): task eval runs read their cases from the platform repo and start each
  // case as an eval task through `runs`, which tells them when it ends.
  const taskEvals = deps.taskEvals
    ? new TaskEvalService(
        deps.taskEvals,
        runs,
        deps.tracker,
        // AI-1146 (ADR-0480): evals report on PRs without holding them, until Andy turns it on.
        connection ? reportingOnly(new ConnectedCodeHost(connection)) : null,
        deps.quota ?? null,
        PLATFORM_REPO,
        now,
        undefined,
        deps.runs,
        // AI-885: the `task-evals` check links to the runs page; https only.
        deps.email?.appUrl ?? (deps.publicHost ? `https://${deps.publicHost}` : null),
      )
    : null;
  runs.setTaskEvals(taskEvals);
  // AI-1163: a weekly run on main that scored worse files a flagged ticket in the platform's
  // project, with the cases that got worse and the changes merged since main's run before.
  taskEvals?.setRegressionFiler(
    weeklyRegressionFiler({
      tracker: deps.tracker,
      tickets: () => ticketService,
      host: connection ? new ConnectedCodeHost(connection) : null,
      repo: PLATFORM_REPO,
      projectId: PLATFORM_PROJECT_ID,
      now,
    }),
  );
  service.setTicketClosed((ticket) => platformFixes.closed(ticket));
  // AI-1088: a closed ticket's follow-ups and a held accept's repair refine run on the queue, so
  // the move, cancel or accept answers once it is saved.
  service.setFollowUpQueue(deps.watchdog?.queue ?? null);
  // AI-872: a merge_hold flag leaves Needs-you only while the To merge list shows its PR.
  service.setToMergeRuns(deps.runs);
  // AI-188: a deploy to a project's first environment starts its verify task (ADR-0159).
  const verification =
    deps.deployments && connection
      ? new VerificationService({
          tracker: deps.tracker,
          deployments: deps.deployments,
          codeHost: new ConnectedCodeHost(connection),
          starter: runs,
          tickets: service,
          // ADR-0270: one health check of the deployed app before anything else.
          ...(deps.healthProbe ? { health: deps.healthProbe } : {}),
          quotaLevels: async (projectId) =>
            subscriptionQuotaLevels(deps.quota ?? null, await runs.routingOf(projectId), now()),
          // AI-659: a failed deploy run is left to its Fix deploy ticket and sends no ticket back.
          ...(deployFixes
            ? {
                openDeployFix: (repo: string, runId: string | null) =>
                  deployFixes.openFix(repo, runId),
              }
            : {}),
          now,
        })
      : null;
  const projectHost = connection ? new ConnectedCodeHost(connection) : null;
  // AI-113: a registered repo gets its baseline PR through the App (none without a code host).
  const baseline = projectHost ? new BaselineProposer(projectHost, deps.tracker, now) : null;
  // AI-239: routing settings; each save is logged when the change log is configured.
  const routing = deps.routing
    ? new RoutingSettings(deps.routing, deps.tracker, deps.configChanges ?? null, now)
    : null;
  const projects = new ProjectService(
    deps.tracker,
    projectHost,
    // AI-868: a settings save (builds turned on) may clear why a task couldn't start; Autopilot's
    // pass starts it once. The pass reads the project's own switch and never throws. AI-1083:
    // both run on the background queue, so the save answers once it is written.
    async (projectId) => {
      await wakeSoon(projectId);
      if (autopilotTasks) await autopilotPass(projectId);
    },
    now,
    deps.configChanges ?? null,
    undefined,
    () => globalSpendCaps.caps(),
    baseline ? (project) => baseline.onProjectRegistered(project) : null,
    // AI-541: a new project saves global's routing defaults as its own, so setup needs no confirm.
    routing ? (project) => routing.saveDefaults(project.id, "created") : null,
  );
  // AI-1088: the baseline PRs run on the queue, so a create answers once the project is saved.
  projects.setFollowUpQueue(deps.watchdog?.queue ?? null);
  // AI-74: a clear wakes every project, as a settings change wakes one. AI-261: it clears at
  // the lowest claude-sub pause level any project's routing dispatches under. AI-1083: each
  // project's tick is queued, so the clear answers without waiting on every project's dispatch.
  const quota = new QuotaClearer(
    deps.quota ?? null,
    now,
    async () => {
      for (const p of await deps.tracker.listProjects()) await wakeSoon(p.id);
    },
    async () => {
      const projects = await deps.tracker.listProjects();
      const routings = await Promise.all(projects.map((p) => runs.routingOf(p.id)));
      return lowestThresholds("claude-sub", routings, CLAUDE_SUB_THRESHOLDS);
    },
  );
  // AI-901: blockers that stop all work, for the inbox, MCP, the digest and the at-once email.
  const criticalBlockers = new CriticalBlockersReader(
    deps.tracker,
    mergeHolds,
    quota,
    () => gitHubLimit.limitedUntil(),
    deps.stalls ?? null,
  );
  // AI-717: one Autopilot log for every slice, so the daily cap and Undo see every action (tests,
  // local dev: in memory). AI-721: the digest lists its choices.
  const autopilotLog = deps.autopilotLog ?? new InMemoryAutopilotLog();
  const digest = new DigestReader(
    deps.tracker,
    deps.runs,
    deps.quota ?? null,
    now,
    tickets,
    mergeHolds,
    // AI-385: the handover's next-up dry run asks what the dispatcher asks, and starts nothing.
    new DispatchFactsReader(runs, deps.runs, deps.quota ?? null, now),
    deps.milestones ?? null,
    autopilotLog,
    deps.stalls ?? null,
  );
  // AI-323 (ADR-0137): Andy's first digest read after a day ends starts its summary task.
  const digestSummaries =
    deps.digestSummaries && deps.releaseNotes
      ? new DigestSummaryService({
          store: deps.digestSummaries,
          tracker: deps.tracker,
          releaseNotes: deps.releaseNotes,
          tickets,
          milestones: deps.milestones ?? null,
          digest,
          starter: runs,
          quotaLevels: async (projectId) =>
            subscriptionQuotaLevels(deps.quota ?? null, await runs.routingOf(projectId), now()),
          now,
        })
      : null;
  const brief = new BriefService(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
  );
  // AI-304: milestones (ADR-0131); each write is logged when the change log is configured.
  const milestoneService = deps.milestones
    ? new MilestoneService(deps.tracker, deps.milestones, deps.configChanges ?? null, now)
    : null;
  // AI-494: the architecture foundation PR, rendered from the merged brief.
  const architecture = new ArchitectureSeedService(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
  );
  // AI-740: section edits in place, held as pending changes and sent as one docs PR.
  const sectionEdits = new SectionEditService(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
    undefined,
    async () => {
      const slug = (await connection?.get())?.slug;
      return slug ? `${slug}[bot]` : null;
    },
  );
  // AI-738: product and architecture sections, read from the repo.
  const sections = new SectionService(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
    sectionEdits,
    { view: (project) => firstFill?.view(project) ?? Promise.resolve(null) },
  );
  // AI-742: Ask for changes, the one chat box; proposals become section edits (source chat).
  const sectionChat = new SectionChatService(deps.tracker, sections, sectionEdits, chat, now);
  // AI-645 (ADR-0234): Chat with Andy Intelligence, one conversation per anchor.
  const itemChat = new ItemChatService(
    {
      tracker: deps.tracker,
      runs: deps.runs,
      milestones: deps.milestones ?? null,
      chats: deps.itemChats ?? new InMemoryItemChatStore(),
      // AI-647: a failed task's log, read once per conversation.
      codeHost: connection ? new ConnectedCodeHost(connection) : null,
    },
    chat,
    now,
    // AI-646: the opted-in MCP tools, for the caller; `services` is set below.
    (actor) =>
      ChatActionCatalog.of({ ...services, email: "", actor, projectAccess: deps.projectAccess }),
    // AI-648: MCP read tools inside a turn, as the caller; `services` is set below.
    (actor) => chatReadTools(services, actor, input.projectAccess),
  );
  // AI-741 (ADR-0297): the first fill drafts every empty section; needs GitHub.
  const firstFill: FirstFillService | null = connection
    ? new FirstFillService({
        tracker: deps.tracker,
        sections,
        edits: sectionEdits,
        runs: deps.runs,
        start: runs,
        now,
      })
    : null;
  const newWork = new NewWorkSortService({
    tracker: deps.tracker,
    turn: chat ? chatSortTurn(chat) : null,
  });
  // AI-436: a ticket's refine chat, the same way; applying goes through the refine gate.
  const refineChat = new RefineChatService(
    deps.tracker,
    new RefineChats(deps.tracker, runs.refineGate(), deps.runs, now),
    connection ? new ConnectedCodeHost(connection) : null,
    chat,
    now,
  );
  // AI-720: built below with Autopilot; a new draft queues its grace-end check.
  let autopilotDrafts: AutopilotDrafts | null = null;
  const breakdowns: EpicBreakdownService | null =
    deps.epicBreakdowns && milestoneService
      ? new EpicBreakdownService(
          deps.tracker,
          deps.epicBreakdowns,
          service,
          milestoneService,
          now,
          // AI-536: a draft that waits for Andy is emailed (Needs-you), with its reason and action.
          // AI-720: and Autopilot looks at it once its grace period ends.
          // Queued first (it never throws), so an email failure can't skip it.
          async (epic, waiting) => {
            await autopilotDrafts?.schedule(epic.projectId, epic.id);
            if (email) await email.breakdownNeedsYou(epic, waiting);
          },
          // AI-894 (ADR-0300): Andy's approval queues its tickets' creation; no queue: inline.
          deps.watchdog?.queue ?? null,
        )
      : null;
  // AI-527: drafting an epic's tickets directly on Claude when chat is on, else an agent task.
  const epicDrafts = breakdowns
    ? new EpicDraftService(deps.tracker, breakdowns, brief, chat, runs, deps.runs, now)
    : null;
  // AI-774 (ADR-0311): Plan this change, from pending section edits to milestones, epics and
  // tickets, drafted in one direct model turn. Needs milestones (their store).
  const planChanges = milestoneService
    ? new PlanChangeService(
        deps.tracker,
        milestoneService,
        service,
        sectionEdits,
        // AI-896 (ADR-0300): Andy's approval queues its records' creation; no queue: inline.
        { now, queue: deps.watchdog?.queue ?? null },
      )
    : null;
  const planChangeDrafts = planChanges ? new PlanChangeDraftService(planChanges, chat) : null;
  // AI-546: auto-plan drafts the current milestones' epics' breakdowns on its own, as
  // `system`, capped per project per day; the web and MCP `run_auto_plan` start a sweep.
  const autoPlan =
    breakdowns && milestoneService
      ? new AutoPlan({
          tracker: deps.tracker,
          milestones: milestoneService,
          hasBreakdown: async (projectId, epicId) =>
            (await breakdowns.get(projectId, epicId)).breakdown !== null,
          startBreakdown: async (projectId, epicId) => {
            try {
              await runs.requestEpicTask(projectId, epicId, "system", { auto: true });
            } catch (err) {
              // Refused by a rule or dial before the task ran: no spend, so the claim goes back.
              if (err instanceof DomainError) throw new AutoPlanRefused(err.message);
              throw err;
            }
          },
          now,
        })
      : null;
  // AI-583: the system review record: merged security reviews (milestone-end reviews were
  // recorded here until AI-770 folded them into the weekly reviews).
  const systemReviews: SystemReviewService | null = deps.systemReviews
    ? new SystemReviewService(deps.systemReviews, now)
    : null;
  // AI-584: the Reviews page reads the record; every finding is decided on its run.
  const systemReviewsPage: SystemReviewsPage | null = deps.systemReviews
    ? new SystemReviewsPage(
        deps.systemReviews,
        deps.tracker,
        service,
        now,
        deps.systemReviewSummaries ?? null,
      )
    : null;
  // AI-593: the weekly summary, written by one capped chat turn per project and week after the
  // weekly review pass; null without the record, the summary store or the chat gateway.
  const systemReviewSummaries: SystemReviewSummaryService | null =
    deps.systemReviews && deps.systemReviewSummaries && chat
      ? new SystemReviewSummaryService({
          tracker: deps.tracker,
          reviews: deps.systemReviews,
          summaries: deps.systemReviewSummaries,
          runs: deps.runs,
          writer: chatSummaryWriter(chat),
          now,
        })
      : null;
  // AI-591: review rows in Needs-you, read from the record and the weekly tasks (cached a minute).
  const systemReviewAlerts: SystemReviewAlertsReader | null = deps.systemReviews
    ? new SystemReviewAlertsReader({
        tracker: deps.tracker,
        store: deps.systemReviews,
        runs: deps.runs,
        now,
      })
    : null;
  const configProposals = deps.configChanges
    ? new ConfigProposals(
        deps.tracker,
        deps.reviewFindings ?? noReviewFindings,
        deps.configChanges,
        now,
        undefined,
        undefined,
        deps.runs,
        undefined,
        // AI-540: accepting opens the App's PR adding the rule to the file.
        connection ? new ConnectedCodeHost(connection) : null,
        // AI-567 (ADR-0214): managed projects' platform-wide lessons become tickets in project
        // `ai`, the platform's own (its repo is the baseline source), capped per project per day.
        {
          projectId: PLATFORM_PROJECT_ID,
          tickets: service,
          comments: deps.tracker,
          appUrl:
            deps.email?.appUrl ??
            (deps.publicHost ? `https://${deps.publicHost}` : "http://localhost"),
        },
      )
    : null;
  // AI-897 (ADR-0300): Andy's accept opens its PR in the background; no queue: inline.
  configProposals?.queueAcceptsOn(deps.watchdog?.queue ?? null);
  // AI-717 (ADR-0247): Autopilot decides what each sweep leaves pending, by its recommendation.
  // One log for both, so the daily cap and Undo see every action (`autopilotLog`, above).
  const autopilot =
    configProposals && deps.configChanges
      ? new Autopilot(
          deps.tracker,
          autopilotLog,
          configProposals,
          deps.configChanges,
          connection ? new ConnectedCodeHost(connection) : null,
          now,
        )
      : null;
  if (configProposals && autopilot) {
    configProposals.onSwept((projectId) => autopilot.decideConfigChanges(projectId));
  }
  // AI-159: the What's new read; absent without a release-note store (route and tool both).
  const whatsNew = deps.releaseNotes
    ? new WhatsNewReader(deps.tracker, deps.releaseNotes, tickets)
    : null;
  // AI-183: M6.9: releases; absent without a deployment or release-note store (route and tool
  // both). Before GitHub is connected, every compare answers "unknown", so nothing is cached.
  const releases =
    deps.deployments && deps.releaseNotes
      ? new ReleaseReader(
          deps.deployments,
          connection
            ? new ConnectedCodeHost(connection)
            : { listCommitsBetween: () => Promise.resolve(null) },
          deps.releaseNotes,
          deps.tracker,
          tickets,
          now,
        )
      : null;
  // AI-199: M6.12: promote and rollback; absent without a deployment or release-request store
  // (routes and tools both). The code host is read per call, so connecting GitHub later works.
  const releaseRequests =
    deps.deployments && deps.releaseRequests
      ? new ReleaseService({
          tracker: deps.tracker,
          deployments: deps.deployments,
          requests: deps.releaseRequests,
          codeHost: async () => (connection ? connection.codeHost() : null),
          queue: deps.watchdog?.queue ?? null,
          now,
        })
      : null;
  // AI-275: a routing change in a project's log reverts through routing settings; AI-304: a
  // milestone change through the milestone service.
  // AI-586: the baseline settings screen and MCP; its changes revert from Settings changes.
  const baselineConfigs = deps.baselineConfigs ?? new InMemoryBaselineConfigStore();
  // AI-966: a settings apply GitHub's API limit stopped is retried after the reset, not flagged.
  const settingsRetry: SettingsRetry = {
    queue: deps.watchdog?.queue ?? null,
    limitedUntil: () => gitHubLimit.limitedUntil(),
    now,
  };
  const baselineConfig = new BaselineConfigService(
    deps.tracker,
    baselineConfigs,
    BUNDLED_BASELINE_CATALOG,
    deps.configChanges ?? null,
    now,
  );
  const configRevert = deps.configChanges
    ? new ConfigRevert(
        deps.tracker,
        projects,
        deps.configChanges,
        now,
        routing,
        milestoneService,
        baselineConfig,
      )
    : null;

  const onboarding = new OnboardingReader(
    deps.tracker,
    deps.runs,
    connection ? new ConnectedCodeHost(connection) : null,
    async () => {
      const slug = (await connection?.get())?.slug;
      return slug ? `https://github.com/apps/${slug}/installations/new` : null;
    },
    now,
    deps.deployments ?? null,
    routing,
    deps.agentTokenSync?.ledger ?? null,
  );
  // AI-457: what unfinished tickets are likely to cost, from each project's cached board.
  const estimates = new CostEstimates(board, deps.tracker);
  const roadmap = new RoadmapReader(
    deps.tracker,
    board,
    deps.milestones ?? null,
    estimates,
    // AI-536: runs in flight, waiting breakdowns and open questions for the workflow strips.
    { runs: deps.runs, breakdowns: deps.epicBreakdowns ?? null, tracker: deps.tracker },
  );
  // AI-498: open high and critical dependency alerts, read from the connected host and cached.
  const alertsReader = new DependencyAlertsReader(
    deps.tracker,
    connection ? new ConnectedCodeHost(connection) : null,
    now,
  );
  // AI-518: each alert group's bump ticket, started on its own (deduped, capped) or by hand.
  const dependencyBumps = deps.dependencyBumps
    ? new DependencyBumps(alertsReader, deps.tracker, service, deps.dependencyBumps, now)
    : null;
  // AI-522: platform catch-up tickets per managed project, opened on their own (once, capped) or by hand.
  const catchUps =
    deps.catchUps && connection
      ? new CatchUps(
          new CodeHostCatchUpSource(
            new ConnectedCodeHost(connection),
            BASELINE_SOURCE,
            BASELINE_REF,
            now,
          ),
          deps.tracker,
          service,
          deps.catchUps,
          BASELINE_SOURCE,
          now,
          baselineConfigs, // AI-587: skipped catch-ups never open a ticket
        )
      : null;
  // AI-718 (ADR-0258): Autopilot restarts failed tasks after a deploy or a commit on main, and
  // ends builds that found nothing to change; its Undo is Autopilot's.
  autopilotTasks = autopilot
    ? new AutopilotTasks(deps.tracker, autopilotLog, runs, service, catchUps, now)
    : null;
  // AI-869 (ADR-0326): a task stopped by the usage limit restarts once the quota reading shows
  // the limit reset; a pass is queued just after the next reset.
  autopilotTasks?.watchQuota(() => quota.status(), deps.watchdog?.queue ?? null);
  // AI-924 (ADR-0312): Autopilot starts again a task that couldn't be dispatched once an hour
  // passed, and refines a not-ready Up next ticket once for what the Ready checklist misses.
  const autopilotRoutine = autopilot
    ? new AutopilotRoutine(
        deps.tracker,
        autopilotLog,
        runs,
        service,
        deps.watchdog?.queue ?? null,
        now,
      )
    : null;
  // AI-868: a project's model settings saved may let a task that couldn't start route now.
  // AI-1083: the pass runs on the background queue, so the save answers once it is written.
  routing?.onProjectSaved(autopilotTasks ? autopilotPass : null);
  // AI-1024: Andy's accept of a held question also starts the repair refine for the fields the
  // Ready checklist still misses, as his own Do all, so the ticket leaves Needs-you.
  const repairRoutine = autopilotRoutine;
  service.setHeldAccepted(
    repairRoutine
      ? async (projectId, ticketId, actor) =>
          // AI-1015: Autopilot's own accept runs the repair under its own rule and caps.
          (actor === AUTOPILOT_ACTOR
            ? await repairRoutine.actOwn(projectId, ticketId)
            : await repairRoutine.actNow(projectId, ticketId, actor)
          ).outcome === "done"
      : null,
  );
  // AI-865: Autopilot presses an `epic_sync` flag's button once, as soon as it is raised.
  const autopilotEpicSync = autopilot
    ? new AutopilotEpicSync(deps.tracker, autopilotLog, service, now)
    : null;
  epicSyncFlagged.press = autopilotEpicSync
    ? (projectId, epicId) => autopilotEpicSync.onFlagged(projectId, epicId)
    : null;
  // AI-943 (ADR-0463): Autopilot files a weekly review's high and critical findings and the weekly
  // summary's recommended next tickets as Ideas tickets, as each lands.
  const autopilotReviewFiling =
    autopilot && deps.systemReviews && systemReviewsPage
      ? new AutopilotReviewFiling({
          tracker: deps.tracker,
          store: autopilotLog,
          reviews: deps.systemReviews,
          page: systemReviewsPage,
          tickets: service,
          now,
        })
      : null;
  if (autopilotReviewFiling) {
    weeklyReviews?.onRecorded((run) => autopilotReviewFiling.onRun(run));
    systemReviewSummaries?.onWritten((summary) => autopilotReviewFiling.onSummary(summary));
  }
  // AI-866: Autopilot presses a `fix_cap` flag's button once per ticket, as soon as it is raised.
  const autopilotFreshBuild = autopilot
    ? new AutopilotFreshBuild(deps.tracker, autopilotLog, freshBuilds, runs, now)
    : null;
  fixer.onCapFlagged = autopilotFreshBuild
    ? (projectId, ticketId) => autopilotFreshBuild.onFlagged(projectId, ticketId)
    : null;
  // AI-867: Autopilot starts one fix build per ticket on a `deploy_failed` flag, on its pass.
  const autopilotDeployFix = autopilot
    ? new AutopilotDeployFix(deps.tracker, autopilotLog, runs, now, deps.watchdog?.queue ?? null)
    : null;
  // AI-1015 (ADR-0428): Autopilot takes the recommended answers on tickets within the project's
  // Tolerance; every pass ends with it, under its own caps.
  const autopilotAnswers = autopilot
    ? new AutopilotAnswers(deps.tracker, autopilotLog, service, runs, now)
    : null;
  if (autopilot && autopilotTasks) {
    const tasks = autopilotTasks;
    const routine = autopilotRoutine;
    autopilot.onTicketUndo((projectId, action, actor) => {
      // AI-1053: an Apply recommended answer reopens the same way (one question, Andy's).
      if (
        autopilotAnswers &&
        (action.kind === "accept_recommendation" || action.kind === "answer_recommended")
      ) {
        return autopilotAnswers.putBack(projectId, action, actor);
      }
      if (autopilotReviewFiling && action.kind === "file_review_ticket") {
        return autopilotReviewFiling.putBack(projectId, action, actor);
      }
      if (autopilotEpicSync && action.kind === "recompute_epic_stage") {
        return autopilotEpicSync.putBack(projectId, action, actor);
      }
      if (autopilotFreshBuild && action.kind === "fresh_build") {
        return autopilotFreshBuild.putBack(projectId, action, actor);
      }
      if (autopilotDeployFix && action.kind === "deploy_fix_build") {
        return autopilotDeployFix.putBack(projectId, action, actor);
      }
      return routine && isRoutineKind(action.kind)
        ? routine.putBack(projectId, action, actor)
        : tasks.putBack(projectId, action, actor);
    });
  }
  const changeRecords = deps.changeRecords
    ? new ChangeRecords({
        store: deps.changeRecords,
        configChanges: deps.configChanges ?? null,
        tracker: deps.tracker,
        runs: deps.runs,
        improveRuns: deps.improveRuns ?? null,
        findings: deps.reviewFindings ?? noReviewFindings,
        now,
      })
    : null;
  // AI-947 (ADR-0512): after each verdict pass, Autopilot opens a revert PR on `worse` and a
  // retire PR on a rule's `no_effect` twice, logged with Undo (which closes the PR).
  if (changeRecords && deps.changeRecords && autopilot) {
    const followUps = new ChangeFollowUps({
      store: deps.changeRecords,
      measure: (projectId, signal, from, to) => changeRecords.measure(projectId, signal, from, to),
      tracker: deps.tracker,
      configChanges: deps.configChanges ?? null,
      host: connection ? new ConnectedCodeHost(connection) : null,
      log: autopilotLog,
      now,
    });
    changeRecords.onPass(() => followUps.run());
    autopilot.onChangeUndo((projectId, action) => followUps.putBack(projectId, action));
  }
  // AI-720 (ADR-0268): Autopilot approves epic breakdowns with no open required question once
  // their grace period ends; every Autopilot pass ends with it, and its Undo is Autopilot's.
  autopilotDrafts =
    autopilot && breakdowns && deps.epicBreakdowns
      ? new AutopilotDrafts(
          deps.tracker,
          autopilotLog,
          deps.epicBreakdowns,
          breakdowns,
          deps.watchdog?.queue ?? null,
          now,
        )
      : null;
  if (autopilot && autopilotDrafts) {
    const drafts = autopilotDrafts;
    autopilot.onBreakdownUndo((projectId, action, actor) =>
      drafts.putBack(projectId, action, actor),
    );
  }
  // Each pass ends with the drafts whose grace period ended, within what is left of its cap.
  // AI-924: routine flags first, then the drafts, within what is left.
  const passRoutine = autopilotRoutine;
  const passDrafts = autopilotDrafts;
  const passEpicSync = autopilotEpicSync;
  const passFreshBuild = autopilotFreshBuild;
  const passDeployFix = autopilotDeployFix;
  const passAnswers = autopilotAnswers;
  // AI-1041: config proposals with a recommendation, on every pass, not only after a sweep.
  const passConfig = autopilot;
  if (
    passRoutine ||
    passDrafts ||
    passEpicSync ||
    passFreshBuild ||
    passDeployFix ||
    passAnswers ||
    passConfig
  ) {
    autopilotTasks?.onPass(async (projectId, budget) => {
      // AI-1015: recommended answers first, under their own caps (they spend none of `budget`);
      // a held question accepted may free the repair refine below.
      const answered = passAnswers ? await passAnswers.pass(projectId) : [];
      const taken = passRoutine ? await passRoutine.pass(projectId, budget) : [];
      // AI-865: an `epic_sync` flag Autopilot didn't press when it was raised.
      if (passEpicSync && budget - taken.length > 0) {
        taken.push(...(await passEpicSync.pass(projectId, budget - taken.length)));
      }
      // AI-866: a `fix_cap` flag Autopilot didn't press when it was raised.
      if (passFreshBuild && budget - taken.length > 0) {
        taken.push(...(await passFreshBuild.pass(projectId, budget - taken.length)));
      }
      // AI-867: a `deploy_failed` flag's one fix build.
      if (passDeployFix && budget - taken.length > 0) {
        taken.push(...(await passDeployFix.pass(projectId, budget - taken.length)));
      }
      if (passDrafts && budget - taken.length > 0) {
        taken.push(...(await passDrafts.pass(projectId, budget - taken.length)));
      }
      if (passConfig && budget - taken.length > 0) {
        taken.push(...(await passConfig.decideConfigChanges(projectId, budget - taken.length)));
      }
      return [...answered, ...taken];
    });
  }
  // AI-218: PRs the merge mode leaves for Andy; release notes read from the connected host.
  const waitingMerges = new WaitingMergesReader(
    deps.tracker,
    deps.runs,
    connection ? new ConnectedCodeHost(connection) : null,
    tickets,
    now,
    // AI-388: each listed PR's place in its repo's merge queue.
    mergeQueue,
    // AI-548: the merge card's checks, reviews, diff size and coverage.
    connection
      ? new MergeEvidenceReader(new ConnectedCodeHost(connection), deps.reviewFindings ?? null)
      : null,
  );
  // AI-518: read through the bumps, which start each group's bump ticket on its own.
  const dependencyAlerts = dependencyBumps ?? alertsReader;
  // AI-549: what each in-review PR waits on; session PRs judged by `merge_pr`'s verdict.
  const prWaits = new PrWaitReader(
    deps.tracker,
    deps.runs,
    connection ? (p, repo, n) => merges.judge(p, repo, n) : null,
    tickets,
    now,
  );
  const services: Services = {
    deps,
    now,
    connection,
    syncer,
    platformFixes,
    fixer,
    deployFixes,
    unownedPrs,
    mergeQueue,
    fileLeases,
    freshBuilds,
    dispatchNext,
    verifyActionsToken:
      github && connection
        ? (github.verifyActionsToken ?? actionsTokenVerifier(github.publicUrl))
        : null,
    verifyBaselineDeviationsToken:
      github && connection
        ? (github.verifyBaselineDeviationsToken ??
          actionsTokenVerifier(baselineDeviationsAudience(github.publicUrl)))
        : null,
    verifySystemReviewModelToken:
      github && connection
        ? (github.verifySystemReviewModelToken ??
          actionsTokenVerifier(systemReviewModelAudience(github.publicUrl)))
        : null,
    tracker: deps.tracker,
    service,
    runs,
    projects,
    digest,
    notifyEmail: email,
    emailKeyInvalid: deps.emailKeyInvalid ?? false,
    // AI-558: the daily digest reads the inbox's sources through `services`, set below.
    dailyDigest: digestEmail(input.email, now, () => services),
    criticalNotices: criticalEmail(input.email, now, () => services),
    quota,
    brief,
    architecture,
    sections,
    sectionEdits,
    sectionChat,
    itemChat,
    firstFill,
    newWork,
    refineChat,
    breakdowns,
    epicDrafts,
    planChanges,
    planChangeDrafts,
    autoPlan,
    systemReviews,
    prOutcomes:
      connection && deps.prOutcomes
        ? new PrOutcomes(deps.prOutcomes, new ConnectedCodeHost(connection), (projectId, at) =>
            dashboardDays.markDay(projectId, at),
          )
        : null,
    evalCandidates:
      connection && deps.taskEvals
        ? new TaskEvalCandidates(
            deps.taskEvals,
            deps.runs,
            synced.tracker,
            new ConnectedCodeHost(connection),
            now,
          )
        : null,
    changeRecords,
    weeklyReviews,
    improve,
    improveRunsPage,
    systemReviewsPage,
    systemReviewAlerts,
    systemReviewSummaries,
    taskEvals,
    configProposals,
    autopilot,
    // AI-925 (ADR-0317): Do all on routine Needs-you groups, through Autopilot's own rules.
    doAll: autopilot
      ? new NeedsYouBatch(
          deps.tracker,
          autopilotLog,
          configProposals,
          {
            routine: autopilotRoutine,
            tasks: autopilotTasks,
            autopilot,
            // AI-1053 (ADR-0488): questions' Apply recommended, Andy's own answers with Undo.
            questions: new ApplyRecommended(deps.tracker, autopilotLog, service, now),
            // AI-979: Merge all, through the same reads and Merge call as the inbox's button.
            merges: new MergeAll({
              waiting: async (projectId) =>
                (await waitingMerges.read(projectId ?? undefined)).merges,
              head: async (m) => {
                const ref = pullRequestRef(m.prUrl);
                if (!ref || !connection) return null;
                return (
                  (await new ConnectedCodeHost(connection).getPullRequest(ref.repo, ref.number))
                    ?.headSha ?? null
                );
              },
              merge: (actor, m) => {
                const ref = pullRequestRef(m.prUrl);
                if (!ref) throw new Error("its PR link isn't a GitHub pull request");
                return merges.merge({ projectId: m.projectId, ...ref }, actor, {
                  ownerApproval: true,
                });
              },
            }),
          },
          now,
        )
      : null,
    autopilotTasks,
    autopilotDrafts,
    autopilotLog,
    configRevert,
    routing,
    milestoneService,
    readCache,
    chat,
    snapshots,
    verifying,
    verification,
    tickets,
    costs: ticketCosts,
    estimates,
    setup: new SetupChecklistReader(
      deps.tracker,
      connection ? new ConnectedCodeHost(connection) : null,
    ),
    onboarding,
    // AI-562: the Add project picker, shared by GET /api/github/repos and list_installed_repos.
    repoChoices: new RepoChoicesReader(deps.tracker, connection),
    // AI-496: baseline version and drift per repo, and the App's update PR.
    baselineDrift: new BaselineDriftService(
      deps.tracker,
      connection ? new ConnectedCodeHost(connection) : null,
      now,
      catchUps,
      baselineConfigs,
      // AI-694: an update PR's ruleset stops requiring checks its workflows dropped.
      connection
        ? (repo, sha, recorded) =>
            new SettingsRollout(
              new ConnectedCodeHost(connection),
              deps.tracker,
              BEFORE_MERGE_DEADLINE_MS,
              baselineConfigs,
            ).beforeUpdateMerge({ repo, sha, recorded })
        : null,
      // AI-1059: an automatic update stopped by GitHub's limit or a red main is retried once.
      {
        retry: settingsRetry,
        mainRed: async (repo) => liveMainRed(await mergeQueues.get(repo), now()),
      },
    ),
    // AI-694: Apply settings retries the after-merge apply, with a web request's time.
    baselineSettings: new BaselineSettingsService(
      deps.tracker,
      connection ? new ConnectedCodeHost(connection) : null,
      connection
        ? new SettingsRollout(
            new ConnectedCodeHost(connection),
            deps.tracker,
            ROLLOUT_DEADLINE_MS,
            baselineConfigs,
            settingsRetry,
          )
        : null,
    ),
    baselineConfigs,
    settingsRetry,
    sourceRuleset: connection
      ? (pr) =>
          new SettingsRollout(new ConnectedCodeHost(connection), deps.tracker).finishSourceMerge(pr)
      : null,
    catchUps,
    baselineConfig,
    // AI-445: the What's next card and MCP `next_actions` share this reader.
    nextActions: new NextActionsReader(
      deps.tracker,
      board,
      brief,
      onboarding,
      roadmap,
      mergeHolds,
      // AI-539: the needs-you action counts what the inbox counts.
      {
        service,
        breakdowns,
        planChanges,
        alertCounts: alertsReader,
        waitingMerges,
        configProposals,
        systemReviewAlerts,
        criticalBlockers,
        tracker: deps.tracker,
      },
      readCache,
    ),
    spend: new SpendSettingsService(
      projects,
      async (id) => (await deps.tracker.getProject(id))?.spendCaps ?? null,
      deps.spendLedger ?? null,
      now,
      globalSpendCaps,
    ),
    globalSpendCaps,
    modelCatalog,
    // AI-296: the board route and MCP `board` share one reader (cache and snapshots).
    board,
    // AI-198, AI-193: each project's board through the same read cache as board polls.
    work: new WorkReader(deps.tracker, board),
    roadmap,
    whatsNew,
    releases,
    // AI-393: project logos; absent without a logo store (routes and tools both).
    logos: deps.projectLogos ? new ProjectLogoService(deps.tracker, deps.projectLogos, now) : null,
    releaseRequests,
    waitingMerges,
    dependencyAlerts,
    alertCounts: alertsReader,
    // AI-558: the plain read, for the daily digest (a digest never starts bumps).
    dependencyAlertsReadOnly: alertsReader,
    dependencyBumps,
    digestSummaries,
    // AI-864: the weekly Needs-you report, for the digest email and MCP `digest`.
    needsYouWeekly: new NeedsYouWeekly(deps.tracker, autopilotLog, now),
    merges,
    prWaits,
    // AI-902: Board → In flight and MCP `list_in_flight`: tasks, in-review PRs and the queue.
    inFlightView: new InFlightViewReader(
      deps.tracker,
      deps.runs,
      runs,
      prWaits,
      new DispatchFactsReader(runs, deps.runs, deps.quota ?? null, now),
      deps.milestones ?? null,
      tickets,
      now,
    ),
    milestones: deps.milestones ?? null,
    // AI-384: MCP `reserve_adr_number`, on the same counter and ADR-folder read as build runs.
    adrNumbers: new AdrNumbers(
      deps.tracker,
      connection ? new ConnectedCodeHost(connection) : null,
      now,
    ),
    mergeHolds,
    mergeQueues,
    criticalBlockers,
    // AI-295: one reader each for the Dashboards routes and MCP `dashboard`.
    dashboard: new DashboardReader(
      deps.tracker,
      dashboardDays,
      new DashboardStageMoves(deps.tracker, deps.stageMoves ?? new InMemoryStageMoveStore()),
      tickets,
      {
        cache: readCache ?? undefined,
        calls: notified.codeHostCallDays ?? null,
        // AI-942: the factory trend's improvements, from the stored change records.
        changeRecords: deps.changeRecords ?? null,
        // AI-1064: each project's last merge and idle reason, from runs and stored PR outcomes.
        activity: deps.prOutcomes
          ? {
              runs: deps.runs,
              prs: deps.prOutcomes,
              ...(deps.stalls ? { stalls: deps.stalls } : {}),
            }
          : undefined,
      },
    ),
    dora: new DoraReader(deps.tracker, deps.deployments ?? null, now, readCache),
    publicUrl: deps.mcp?.publicUrl ?? null,
  };
  // AI-558: queue the next digest at start (deduped per time; never throws).
  void services.dailyDigest?.ensureScheduled();
  // AI-901: the blocker sweep queues itself every 15 minutes from here on.
  void services.criticalNotices?.ensureScheduled();
  return services;
}

/** The at-once blocker email on the email adapter (AI-901); null while email is not configured. */
function criticalEmail(
  email: AppDeps["email"],
  now: () => Date,
  services: () => Services,
): CriticalNotices | null {
  if (!email) return null;
  return new CriticalNotices({
    ledger: email.ledger,
    notifier: email.notifier,
    queue: email.flushQueue,
    appUrl: email.appUrl,
    now: email.now ?? now,
    read: async () => {
      const s = services();
      const [inbox, merges, projects] = await Promise.all([
        s.service.needsYou(),
        s.waitingMerges ? s.waitingMerges.read() : { merges: [] },
        s.tracker.listProjects(),
      ]);
      // The owner's email: every project's blockers.
      const { rows, partial } = await s.criticalBlockers.readWithStatus(
        () => Promise.resolve(true),
        merges.merges,
      );
      const notices = criticalNotices({
        inbox,
        merges: merges.merges,
        blockers: rows,
        projects,
        appUrl: email.appUrl,
      });
      return { notices, partial };
    },
  });
}

/** The daily digest on the email adapter; null while email is not configured (AI-558). */
function digestEmail(
  email: AppDeps["email"],
  now: () => Date,
  services: () => Services,
): DailyDigest | null {
  if (!email) return null;
  return new DailyDigest({
    ledger: email.ledger,
    notifier: email.notifier,
    queue: email.flushQueue,
    appUrl: email.appUrl,
    now: email.now ?? now,
    read: () => readDigestItems(digestSources(services(), email.now ?? now), email.appUrl),
    // AI-1052: the email leads with the inbox's ranked decisions, read as the owner's inbox.
    decisions: () => digestDecisions(services()),
    // AI-593: a sent digest's weekly summaries aren't named again.
    sent: async (items) => {
      const summaries = services().systemReviewSummaries;
      if (!summaries) return;
      const at = (email.now ?? now)().toISOString();
      for (const i of items) {
        if (i.summary) await summaries.markDigested(i.summary.projectId, i.summary.week, at);
      }
    },
  });
}

/**
 * The owner's inbox decisions (AI-1052), from the readers `list_needs_me` uses; alerts read only
 * (no bump starts; AI-518). Every project: the digest goes to the owner.
 */
async function digestDecisions(s: Services) {
  const waiting = await readWaiting(
    {
      service: s.service,
      breakdowns: s.breakdowns,
      planChanges: s.planChanges,
      alertCounts: s.dependencyAlertsReadOnly,
      waitingMerges: s.waitingMerges,
      configProposals: s.configProposals,
      systemReviewAlerts: s.systemReviewAlerts,
      criticalBlockers: s.criticalBlockers,
      roadmap: s.roadmap,
      tracker: s.tracker,
    },
    "andy",
    () => Promise.resolve(true),
  );
  return decisionsOf(waiting);
}

/** The digest's sources: the inbox's readers, alerts read only (no bump starts; AI-518). */
function digestSources(s: Services, now: () => Date = s.now): DigestSources {
  return {
    tracker: s.tracker,
    needsYou: () => s.service.needsYou(),
    breakdowns: async () => (s.breakdowns ? s.breakdowns.waiting() : []),
    merges: async () => (s.waitingMerges ? s.waitingMerges.read() : { merges: [] }),
    alerts: () => s.dependencyAlertsReadOnly.read(),
    // AI-901: the owner's digest: every project's blockers.
    blockers: (merges) => s.criticalBlockers.read(() => Promise.resolve(true), merges),
    // AI-591: every project's review rows (the digest goes to the owner).
    systemReviews: async () => (s.systemReviewAlerts ? s.systemReviewAlerts.read() : []),
    // AI-593: summaries no sent digest has named yet; marked once a digest naming them is sent.
    summaries: async () => (s.systemReviewSummaries ? s.systemReviewSummaries.undigested() : []),
    // AI-784: the week's product and tech changes, from release notes (one capped read).
    weekChanges: async (projectId) => {
      const notes = s.deps.releaseNotes;
      if (!notes) return whatChangedOf([]);
      const to = s.now();
      const from = new Date(to.getTime() - 7 * 86_400_000);
      return whatChangedOf(
        await notes.listForProject(projectId, {
          since: from.toISOString(),
          until: to.toISOString(),
          limit: RELEASE_NOTE_LIST_MAX,
        }),
      );
    },
    // AI-721: each project's Autopilot choices in the last 24 hours, with their Undo.
    autopilot: async (projectId) => {
      const to = s.now();
      const from = new Date(to.getTime() - 86_400_000);
      const state = await s.autopilotLog.get(projectId);
      return autopilotDigest(projectId, state?.actions ?? [], { from, to });
    },
    // AI-864: each project's weekly Needs-you report, on Mondays (the digest's time zone) only.
    needsYouWeek: needsYouWeekOnMonday(s.needsYouWeekly, now, DIGEST_TIME_ZONE),
  };
}
