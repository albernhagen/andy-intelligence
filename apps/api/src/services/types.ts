import type { OpenAPIHono } from "@hono/zod-openapi";
import type {
  SyncRuns,
  CiFixRuns,
  FreshBuilds,
  CriticalNotices,
  NeedsYouNotices,
  DeployFixes,
  UnownedPullRequests,
  PlatformFixes,
  MergeQueue,
  ConfigProposals,
  AutopilotDrafts,
  AutopilotTasks,
  FirstFillService,
  BriefService,
  EpicBreakdownService,
  RunService,
  SectionEditService,
  SystemReviewService,
  WeeklyReviewService,
  ImproveService,
  SystemReviewAlertsReader,
  NewWorkSortService,
  IdeaReviewService,
  SystemReviewSummaryService,
  SystemReviewsPage,
  ReviewDispatches,
  TaskEvalService,
  TicketService,
  DependencyAlertsReader,
  ProjectReadCache,
  TicketSnapshots,
  VerifyingChecks,
  VerificationService,
  PrOutcomes,
  TaskEvalCandidates,
  ChangeRecords,
  FileLeases,
} from "@andy/domain";
import type { BaselineConfigStore, AutopilotLog, Ticket } from "@andy/contracts";
import type { AppDeps } from "../app";
import type { AuthEnv } from "../auth";
import type { GitHubConnection } from "../github/connection";
import type { SettingsRetry } from "../github/settings-retry";
import type { ChatService } from "../chat-service";
import type { EpicDraftService } from "../epic-draft-service";
import type { ActionsTokenVerifier } from "../github/token";
import type { ToolServices } from "../mcp/tool-deps";
import type { CriticalBlockersReader } from "../critical-blockers";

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
  /** AI-1082: wakes a project's build queue on the background queue (inline without one). */
  wakeSoon: (projectId: string) => Promise<void>;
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
  /** Ideas review (AI-1292): recommendations per idea; fails saying why without chat. */
  ideaReviews: IdeaReviewService;
  snapshots: TicketSnapshots | null;
  /** The 2-hour Verifying check (AI-181), delivered by the watchdog queue. */
  verifying: VerifyingChecks;
  /** AI-188: starts verify tasks on deploys and retries waiting ones; null without deployments. */
  verification: VerificationService | null;
  /** AI-558: dependency alerts without the bump-starting read (AI-518), for the daily digest. */
  dependencyAlertsReadOnly: Pick<DependencyAlertsReader, "read">;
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
  /** AI-1363: Needs-you pushes and email; its grouped pushes end on the email flush path. */
  needsYouNotices: NeedsYouNotices | null;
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
  /** PR reviews started from the default branch (AI-1433, ADR-0715); null without GitHub or a store. */
  reviewDispatches: ReviewDispatches | null;
}

/** A module's routes: registered from its own file and listed once in `public-routes.ts` or `api-routes.ts`. */
export type RouteModule = (app: OpenAPIHono<AuthEnv>, services: Services) => void;

/** The platform's own project (andy-intelligence): platform feedback is filed here (AI-567). */
export const PLATFORM_PROJECT_ID = "ai";

/**
 * Services a closure built early calls, but that `createServices` builds later (the wiring has
 * cycles: the run service ends runs into the dispatcher, the dispatcher into Autopilot). Each is
 * set once, right where it is built, and read only when the closure runs, after `createServices`
 * returned. Null until then.
 */
export interface LateServices {
  /** AI-865: a sync that still fails after its retries is Autopilot's to press once. */
  epicSyncPress: ((projectId: string, epicId: string) => Promise<unknown>) | null;
  /** AI-857 (ADR-0352): an epic whose last ticket merged starts the integrator. */
  epicMergedStart: ((epic: Ticket) => Promise<unknown>) | null;
  runs: RunService | null;
  runEnded: ((projectId: string) => Promise<void>) | null;
  /** The ticket service (AI-615: the fixers read it when a fix is due). */
  service: TicketService | null;
  firstFill: FirstFillService | null;
  breakdowns: EpicBreakdownService | null;
  epicDrafts: EpicDraftService | null;
  brief: BriefService | null;
  sectionEdits: SectionEditService | null;
  systemReviewsPage: SystemReviewsPage | null;
  verification: VerificationService | null;
  configProposals: ConfigProposals | null;
  autopilotTasks: AutopilotTasks | null;
  autopilotDrafts: AutopilotDrafts | null;
  services: Services | null;
}

/** Every late service unset. */
export function lateServices(): LateServices {
  return {
    epicSyncPress: null,
    epicMergedStart: null,
    runs: null,
    runEnded: null,
    service: null,
    firstFill: null,
    breakdowns: null,
    epicDrafts: null,
    brief: null,
    sectionEdits: null,
    systemReviewsPage: null,
    verification: null,
    configProposals: null,
    autopilotTasks: null,
    autopilotDrafts: null,
    services: null,
  };
}

/** A late service a closure needs; throws when it is called before `createServices` set it. */
export function need<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`${what} isn't wired yet`);
  return value;
}
