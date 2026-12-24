import { z } from "zod";
import type { AgentTokenTarget, AgentTokenWrite } from "../entities/agent-token";
import { CostTotals } from "../entities/cost";
import type { DependencyAlertListing, ImageScanListing } from "./dependency-alerts";
import {
  Assumption,
  EpicOutcome,
  AutoMerge,
  MergeModeChoice,
  EnvironmentPolicy,
  DeployKind,
  ProjectSpendCaps,
  BillingType,
  DorStatus,
  EventActor,
  Id,
  MilestoneId,
  NeedsYouReason,
  Project,
  QueuedStep,
  Worker,
  ProviderKey,
  Question,
  questionFormatFields,
  QuestionStatus,
  QuotaReading,
  Route,
  type QuotaClear,
  type QuotaDiscard,
  type QuotaWindow,
  Run,
  RunExecutor,
  RunStatus,
  RunStep,
  ScopeList,
  TouchesInput,
  Stage,
  Ticket,
  TicketOverridesInput,
  TicketScoreFields,
  TicketVerification,
  Timestamp,
  Urgency,
  type AnsweredVia,
  type CodeHostConnection,
  type ChangedFile,
  type ChangedPatch,
  type FileProposal,
  type AppAccess,
  type BaselineProposal,
  type RepoSettingRead,
  type RepoSettingMethod,
  type CodeHostEvent,
  type CheckAnnotation,
  type CommitCheck,
  type HeadCheck,
  type Listing,
  type PullRequest,
  type PullRequestCommit,
  type CommitRange,
  type PullRequestDetails,
  type OpenPullRequest,
  type ProposedPullRequest,
  type Repo,
  type RepoToken,
  type RequiredCheck,
  type AdrHoldRequest,
  type AdrHoldResult,
  type TicketEvent,
  type WorkflowDispatch,
  type WorkflowRun,
  projectDispatchPatch,
  projectNotifyPatch,
  projectRefineChatPatch,
  projectOnboardingPatch,
} from "../entities";
import { projectAutoPlanPatch } from "../entities/auto-plan";
import { projectSectionPatch, type DocsCommit } from "../entities/sections";
import { projectSectionChatPatch } from "../entities/section-chat";
import { projectPlanChangePatch } from "../entities/plan-change";
import { projectSystemReviewPatch } from "../entities/system-review";
import { projectCheckCommandPatch } from "../entities/check-commands";

/**
 * Ports (ARCHITECTURE §6). Adapters implement these; the domain only sees these types.
 * WorkTracker, RunStore, WatchdogQueue, Executor, QuotaSource, OAuthGrantStore, CodeHost, CodeEventLog and
 * CodeHostConnectionStore have fakes + contract suites (see ../testing).
 * The rest are plain interfaces until a second adapter exists (ADR-0012).
 */

// ── WorkTracker ──────────────────────────────────────────────────────────────
// System of record for work (ADR-0016): projects, tickets, their history and questions.
// Storage only: stage rules and the Definition of Ready live in @andy/domain. Every write
// appends its TicketEvent in the same atomic step, so history can't miss a change.

/** A failed precondition the caller can act on; the API maps these to HTTP statuses. */
export class WorkTrackerError extends Error {
  constructor(
    readonly code: "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "WorkTrackerError";
  }
}

export const NewProject = Project.pick({ name: true, key: true }).extend({
  repos: Project.shape.repos.default([]),
  autonomy: Project.shape.autonomy.default("gated"),
});
export type NewProject = z.input<typeof NewProject>;

/** A title alone is a valid ticket (ADR-0058); refine drafts the rest. */
export const NewTicket = Ticket.pick({ title: true }).extend({
  type: Ticket.shape.type.default(null),
  body: z.string().default(""),
  parentId: Id.nullable().default(null),
  acceptanceCriteria: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  size: Ticket.shape.size.default(null),
  sizeReason: Ticket.shape.sizeReason.default(null),
  outcome: Ticket.shape.outcome,
  needsCheck: Ticket.shape.needsCheck,
  outOfScope: Ticket.shape.outOfScope,
  touches: TouchesInput.default([]),
  overrides: TicketOverridesInput.default({}),
  blockedBy: z.array(Id).default([]),
  needsAttention: z.boolean().default(false),
  /** Why the system made a flagged ticket (ADR-0189); required with `needsAttention` from it. */
  needsYouReason: NeedsYouReason.nullable().default(null),
  dorStatus: DorStatus.default("not_met"),
});
export type NewTicket = z.input<typeof NewTicket>;

/** Fields a caller may edit directly. Stage moves go through `stage` so they get their own event. */
export const TicketFields = Ticket.pick({
  type: true,
  title: true,
  body: true,
  parentId: true,
  acceptanceCriteria: true,
  assumptions: true,
  size: true,
  sizeReason: true,
  outOfScope: true,
  touches: true,
  overrides: true,
  needsAttention: true,
  needsYouReason: true,
  dorStatus: true,
  blockedBy: true,
  rank: true,
  archived: true,
  upNextRank: true,
  upNextAt: true,
  queuedStep: true,
  queuedAt: true,
  sentBackReason: true,
  refineAssumptions: true,
  risk: true,
  riskReason: true,
  confidence: true,
  confidenceReason: true,
  productImpact: true,
  productImpactReason: true,
  architectureImpact: true,
  architectureImpactReason: true,
  outcome: true,
  needsCheck: true,
  urgent: true,
  verification: true,
  postDeployCriteria: true,
  e2e: true,
  previewCheck: true,
})
  .partial()
  // Zod 4 applies defaults inside `.partial()`, which would turn "not given" into "reset":
  // these fields are redeclared without their defaults.
  .extend({
    outOfScope: ScopeList.optional(),
    touches: TouchesInput.optional(),
    /** Inputs refuse the removed `epic` merge mode (AI-769). */
    overrides: TicketOverridesInput.optional(),
    archived: z.boolean().optional(),
    upNextRank: z.string().min(1).nullable().optional(),
    upNextAt: Timestamp.nullable().optional(),
    /** Set only by the system (AI-899): Andy's start waiting for a slot. */
    queuedStep: QueuedStep.nullable().optional(),
    queuedAt: Timestamp.nullable().optional(),
    sentBackReason: z.string().max(300).nullable().optional(),
    /** Set only by the system (ADR-0177, ADR-0188); the edit paths leave it out. */
    needsYouReason: NeedsYouReason.nullable().optional(),
    refineAssumptions: z.array(Assumption).optional(),
    outcome: EpicOutcome.nullable().optional(),
    needsCheck: z.boolean().optional(),
    /** AI-1151: only the owner changes it (`TicketService.update`). */
    urgent: z.boolean().optional(),
    /** Set only by the system on a verify verdict's move (ADR-0239); the edit paths leave it out. */
    verification: TicketVerification.nullable().optional(),
    postDeployCriteria: Ticket.shape.postDeployCriteria.unwrap().optional(),
    /**
     * A top-level epic's milestone (ADR-0131). Set only through the milestone service (AI-304):
     * the ticket edit paths (REST PATCH, `edit_ticket`, `TicketService.edit`) leave it out.
     */
    milestoneId: MilestoneId.nullable().optional(),
    ...TicketScoreFields,
  });
export type TicketFields = z.infer<typeof TicketFields>;

export const TicketChange = z.object({
  fields: TicketFields.default({}),
  stage: z
    .object({ to: Stage, forced: z.boolean().default(false), reason: z.string().nullable() })
    .optional(),
  /** Optimistic concurrency: reject with `conflict` if the ticket changed since this read. */
  ifUpdatedAt: Timestamp.optional(),
});
export type TicketChange = z.input<typeof TicketChange>;

/** What a `pr_linked` event records about a pull request. */
export const PullRequestLink = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  state: z.enum(["open", "closed", "merged"]),
  /**
   * The merge commit on the default branch (AI-188: M6.7), so a deployment can tell which
   * Verifying tickets it contains; absent or null for links before it, or when not merged.
   */
  mergeSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
});
export type PullRequestLink = z.infer<typeof PullRequestLink>;

/** What a board card shows besides the ticket itself (AI-28: Board v2). A read model, never stored. */
export const TicketSummary = z.object({
  openQuestions: z.number().int().nonnegative(),
  /** The newest run queued or running; null when none is in flight. */
  run: Run.pick({
    id: true,
    step: true,
    status: true,
    startedAt: true,
    createdAt: true,
  }).nullable(),
  /** The latest `pr_linked` event's pull request; null when none (or not looked up). */
  pullRequest: PullRequestLink.nullable(),
  /** Resolved at read time (ADR-0082). */
  worker: Worker,
  /**
   * The ticket's stored cost totals over its finished agent tasks (AI-456, ADR-0183); null or
   * absent: none finished, or not read.
   */
  cost: CostTotals.nullable().optional(),
  /** True when the ticket's totals could not be read, so `cost` may be missing some (AI-456). */
  costMissing: z.boolean().optional(),
});
export type TicketSummary = z.infer<typeof TicketSummary>;

/** A ticket as the board shows it. */
export const BoardTicket = Ticket.extend({ summary: TicketSummary });
export type BoardTicket = z.infer<typeof BoardTicket>;

export const NewQuestion = Question.pick({ text: true }).extend({
  ...questionFormatFields,
  options: z.array(z.string()).default([]),
  suggestedAnswer: z.string().nullable().default(null),
  assumptions: z.array(z.string()).default([]),
  urgency: Question.shape.urgency.default("normal"),
  cost: Question.shape.cost,
});
export type NewQuestion = z.input<typeof NewQuestion>;

/**
 * A question as the API or MCP asks it (AI-1015): `cost` gates Autopilot's answers, so only refine
 * sets it; a caller's `cost` is dropped and the question waits for Andy (`no_cost_rating`).
 */
export const AskedQuestion = NewQuestion.omit({ cost: true });

export const QuestionFilter = z.object({
  projectId: Id.optional(),
  ticketId: Id.optional(),
  status: QuestionStatus.optional(),
  /**
   * Only questions asked at or after this time (AI-949): the daily question cap counts a day's
   * questions without reading every question the project ever had.
   */
  createdSince: Timestamp.optional(),
});
export type QuestionFilter = z.infer<typeof QuestionFilter>;

/** Project settings Andy can change after registration. */
/**
 * Project settings a patch may change. Declared without defaults: Zod's `.partial()` keeps
 * field defaults, so a patch of one switch would reset the others.
 */
export const ProjectPatch = z.strictObject({
  autoRefine: z.boolean().optional(),
  autoBump: z.boolean().optional(),
  autoCatchUp: z.boolean().optional(),
  autopilot: z.boolean().optional(),
  ...projectAutoPlanPatch,
  ...projectSystemReviewPatch,
  autoBuild: z.boolean().optional(),
  buildEnabled: z.boolean().optional(),
  buildEnabledBy: z.string().max(320).nullable().optional(),
  buildEnabledAt: Timestamp.nullable().optional(),
  dailyQuestionCap: Project.shape.dailyQuestionCap.unwrap().optional(),
  autoMerge: AutoMerge.optional(),
  /** Null clears it back to the `autoMerge` mapping (a revert of the first change). */
  mergeMode: MergeModeChoice.nullable().optional(),
  ...projectDispatchPatch,
  ...projectNotifyPatch,
  ...projectRefineChatPatch,
  ...projectOnboardingPatch,
  ...projectSectionPatch,
  ...projectPlanChangePatch,
  ...projectSectionChatPatch,
  defaultWorker: Worker.optional(),
  environments: EnvironmentPolicy.optional(),
  deployKind: DeployKind.optional(),
  ...projectCheckCommandPatch,
  spendCaps: ProjectSpendCaps.optional(),
  /** Set only by the logo service (AI-393), never through ProjectSettings. */
  logoUpdatedAt: Timestamp.nullable().optional(),
});
export type ProjectPatch = z.infer<typeof ProjectPatch>;

/** The settings a caller may change; who and when (`buildEnabledBy/At`) are set by the domain. */
export const ProjectSettings = ProjectPatch.pick({
  autoRefine: true,
  autoBump: true,
  autoCatchUp: true,
  autopilot: true,
  autoPlan: true,
  systemReviews: true,
  autoBuild: true,
  buildEnabled: true,
  dailyQuestionCap: true,
  autoMerge: true,
  mergeMode: true,
  runsAtOnce: true,
  parallelBuilds: true,
  epicRunsAtOnce: true,
  paused: true,
  milestonesInOrder: true,
  autoBuildMaxSize: true,
  toleranceRisk: true,
  toleranceConfidence: true,
  defaultWorker: true,
  emailNotifications: true,
  environments: true,
  deployKind: true,
  checkCommands: true,
  e2eCommand: true,
  spendCaps: true,
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;

export const TicketFilter = z.object({
  stage: Stage.optional(),
  needsAttention: z.boolean().optional(),
  archived: z.boolean().optional(),
  /**
   * true: only Up next tickets (Backlog with an `upNextRank`, ADR-0075), read without the rest
   * of the Backlog (AI-315: dispatch reads only what it uses).
   */
  upNext: z.literal(true).optional(),
  /**
   * true: only tickets with a queued start (`queuedStep`, AI-899), read by a single-field
   * inequality on `queuedAt` without the rest of the project.
   */
  queued: z.literal(true).optional(),
  /** Only the children of this ticket (ADR-0164: an epic's stage is synced from them). */
  parentId: Id.optional(),
  /**
   * Only tickets whose own `milestoneId` is this (AI-482: a milestone's top-level epics, for the
   * milestones-in-order rule). Only top-level epics hold one, so callers still check the type.
   */
  milestoneId: MilestoneId.optional(),
});
export type TicketFilter = z.infer<typeof TicketFilter>;

/**
 * Read caps (ADR-0191, AI-1079): the most documents one list read takes. Set well above real
 * use; a read that reaches its cap returns the cut list and the adapter logs a warning.
 */
export const TICKET_LIST_READ_MAX = 5_000;
/** One ticket's history events per read (all events, or one kind of them). */
export const TICKET_EVENT_READ_MAX = 2_000;
/** Questions per `listQuestions` read. */
export const QUESTION_LIST_READ_MAX = 2_000;

export interface WorkTracker {
  /** Project id is the lowercased key; a duplicate key is a `conflict`. */
  createProject(input: NewProject): Promise<Project>;
  getProject(projectId: string): Promise<Project | null>;
  listProjects(): Promise<Project[]>;
  /**
   * `not_found` for an unknown project. With `ifCurrent`, the patch is written only when it
   * answers true for the stored project, in the same atomic step as the write; else a
   * `conflict` and nothing is written (AI-452: a claim only one caller wins).
   */
  updateProject(
    projectId: string,
    patch: ProjectPatch,
    ifCurrent?: (current: Project) => boolean,
  ): Promise<Project>;
  /**
   * Reserves the project's next ADR number atomically: one above both `atLeast` (the highest in
   * the repo's index) and every number reserved before. Never hands out a number twice (ADR-0080).
   */
  reserveAdrNumber(projectId: string, atLeast: number): Promise<number>;
  /**
   * A session's ADR number (AI-384): the same counter as `reserveAdrNumber`, plus a hold for
   * `req.holder`, in one transaction. Expired holds are dropped first; at a cap nothing is
   * reserved and the open holds come back. `not_found` for an unknown project.
   */
  holdAdrNumber(projectId: string, atLeast: number, req: AdrHoldRequest): Promise<AdrHoldResult>;
  /** Drops the holder's holds (its PR merged or closed); the numbers are never reissued. */
  releaseAdrHolds(projectId: string, holder: string): Promise<number[]>;

  /** Allocates the next key (e.g. "AI-7") and appends a `created` event. */
  createTicket(projectId: string, input: NewTicket, actor: EventActor): Promise<Ticket>;
  getTicket(projectId: string, ticketId: string): Promise<Ticket | null>;
  /** Sorted by rank; reads at most `TICKET_LIST_READ_MAX` tickets. */
  listTickets(projectId: string, filter?: TicketFilter): Promise<Ticket[]>;
  /**
   * Every ticket of the project (archived ones too) last changed at or after `since` (ISO time),
   * sorted by rank. Reads only those tickets, at most `TICKET_LIST_READ_MAX`: the board and
   * ticket list refresh with it (AI-317).
   */
  listTicketsChangedSince(projectId: string, since: string): Promise<Ticket[]>;
  /** The project's ticket with this key (e.g. "AI-7"), or null. Reads only that ticket. */
  getTicketByKey(projectId: string, key: string): Promise<Ticket | null>;
  /**
   * Unarchived tickets per stage, every stage present; epics are left out (ADR-0164: an epic is
   * not work, as the board leaves it out). Counted by aggregation queries, not by
   * reading tickets (ADR-0028).
   */
  countByStage(projectId: string): Promise<Record<Stage, number>>;
  /**
   * The children of `parentId` per stage, archived ones too, every stage present (ADR-0164: an
   * epic's stage follows them). Counted by aggregation queries, not by reading tickets, so the
   * cost doesn't grow with the number of children (ADR-0028).
   */
  countChildrenByStage(projectId: string, parentId: string): Promise<Record<Stage, number>>;
  /** Appends `fields_changed` (only fields that differ) and/or `stage_changed`. */
  updateTicket(
    projectId: string,
    ticketId: string,
    change: TicketChange,
    actor: EventActor,
  ): Promise<Ticket>;
  addComment(
    projectId: string,
    ticketId: string,
    body: string,
    actor: EventActor,
  ): Promise<TicketEvent>;
  /** Appends `pr_linked` with the pull request's number, URL and state; the ticket is unchanged. */
  linkPullRequest(
    projectId: string,
    ticketId: string,
    link: PullRequestLink,
    actor: EventActor,
  ): Promise<TicketEvent>;
  /** Oldest first; at most the newest `TICKET_EVENT_READ_MAX` events. */
  listEvents(projectId: string, ticketId: string): Promise<TicketEvent[]>;
  /**
   * The newest `pr_linked` link of the ticket, or null (also for an unknown ticket). Reads only
   * the ticket's `pr_linked` events, not its whole history (AI-317).
   */
  getLatestPullRequest(projectId: string, ticketId: string): Promise<PullRequestLink | null>;
  /**
   * The ticket's `stage_changed` events (at most the newest `TICKET_EVENT_READ_MAX`), oldest
   * first; empty for an unknown ticket. Reads only
   * those events, not the whole history (AI-816: the dashboards replay stage moves).
   */
  listStageChanges(projectId: string, ticketId: string): Promise<TicketEvent[]>;
  /**
   * AI-1184: when the ticket was flagged Needs-you (a `fields_changed` event whose diff sets
   * `needsAttention` to true, so from false), oldest first, at most the newest
   * `TICKET_EVENT_READ_MAX`; empty for an unknown ticket. One narrow read, not the whole history.
   */
  listNeedsYouRaises(projectId: string, ticketId: string): Promise<string[]>;

  /** Appends `question_asked` to the ticket. */
  askQuestion(
    projectId: string,
    ticketId: string,
    input: NewQuestion,
    actor: EventActor,
  ): Promise<Question>;
  /**
   * Asks several questions at once: all are written, or none (one `question_asked` event each).
   * With `runId` the write is idempotent per run: if that run's questions exist already, they
   * are returned and nothing is written, so a replayed agent report can't duplicate them.
   */
  askQuestions(
    projectId: string,
    ticketId: string,
    inputs: NewQuestion[],
    actor: EventActor,
    runId?: string,
  ): Promise<Question[]>;
  /** Only open questions can be answered (`conflict` otherwise); appends `question_answered`. */
  answerQuestion(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<Question>;
  /** Only open questions can be withdrawn (`conflict` otherwise); appends `question_withdrawn`. */
  withdrawQuestion(questionId: string, actor: EventActor): Promise<Question>;
  /**
   * Opens an answered question again, its answer cleared (AI-1015: Undo of Autopilot's answer).
   * Only answered questions (`conflict` otherwise); appends `question_reopened`.
   */
  reopenQuestion(questionId: string, actor: EventActor): Promise<Question>;
  getQuestion(questionId: string): Promise<Question | null>;
  /** Oldest first; reads at most `QUESTION_LIST_READ_MAX` questions. */
  listQuestions(filter?: QuestionFilter): Promise<Question[]>;
}

// ── Executor (DRAFT — do not freeze until two adapters pass; ADR-0006) ───────

export const RunRequest = z.object({
  runId: z.string().min(1),
  projectRef: z.string().min(1),
  ticketRef: z.string().nullable(),
  step: RunStep,
  route: Route,
  /** From the route's Provider: which credential the run uses (ADR-0050). */
  billingType: BillingType.default("subscription"),
  /** A pay_per_use task's budget in micro-USD, for the harness to enforce (AI-248); null otherwise. */
  budgetMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
  instructions: z.string().min(1),
  callbackUrl: z.url().nullable(),
});
export type RunRequest = z.input<typeof RunRequest>;

export const RunHandle = z.object({
  runId: z.string().min(1),
  externalId: z.string().min(1),
  url: z.url().nullable(),
  /** What the run must prove to be on callback; null for executors that don't call back. */
  executor: RunExecutor.nullable().default(null),
});
export type RunHandle = z.infer<typeof RunHandle>;

export const RunReport = z.object({
  runId: z.string().min(1),
  status: RunStatus,
  summary: z.string().nullable(),
  pullRequestUrl: z.url().nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  costIsEstimate: z.boolean(),
});
export type RunReport = z.infer<typeof RunReport>;

export interface Executor {
  start(req: RunRequest): Promise<RunHandle>;
  status(handle: RunHandle): Promise<RunReport>;
  cancel(handle: RunHandle): Promise<void>;
}

// ── RunStore ─────────────────────────────────────────────────────────────────
// Run records (ARCHITECTURE §5): one per executor run, linked to its ticket. Status changes are
// conditional on the current status, so a late or replayed callback can't undo a finished run.
// Errors are WorkTrackerError (`not_found`, `conflict`), mapped the same way by the API.

export const NewRun = Run.pick({
  projectId: true,
  ticketId: true,
  step: true,
  route: true,
  tier: true,
  deadline: true,
  prompt: true,
  maxTurns: true,
  attempt: true,
  retryOf: true,
  touches: true,
  reservedAdr: true,
  syncRun: true,
  fixRun: true,
  idea: true,
  routeSkips: true,
  deploymentId: true,
  verifyTicketIds: true,
  previewCheck: true,
  fetchHosts: true,
  milestoneId: true,
  evalCase: true,
});
export type NewRun = z.input<typeof NewRun>;

/** Fields a status change may set. */
export const RunPatch = Run.pick({
  status: true,
  startedAt: true,
  endedAt: true,
  tokensIn: true,
  tokensOut: true,
  costUsd: true,
  costIsEstimate: true,
  usage: true,
  quotaDelta: true,
  links: true,
  summary: true,
  error: true,
  failure: true,
  blockers: true,
  stoppedAtCap: true,
  executor: true,
  plan: true,
  branch: true,
  toolingFiles: true,
  neededPackages: true,
  pushGrantedAt: true,
  outcome: true,
  wouldAutoMerge: true,
  verification: true,
  previewVerdict: true,
  gateReasons: true,
  protectedFiles: true,
  outsideDocs: true,
  gateFlaggedAt: true,
  touchesCheck: true,
  touchesOutside: true,
  mergeAttemptedSha: true,
  mergeError: true,
  mergeMode: true,
  mergeVerdict: true,
  verdictReasons: true,
  metrics: true,
  syncRun: true,
  prSync: true,
  queueUpdates: true,
  fixRun: true,
  prFix: true,
  evalGrade: true,
  startSha: true,
}).partial();
export type RunPatch = z.input<typeof RunPatch>;

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "running"];

/**
 * Read cap (ADR-0191, AI-1079): the most runs `listForTicket` reads, and `listActive` reads per
 * status. A read that reaches it returns the cut list and the adapter logs a warning.
 */
export const RUN_LIST_READ_MAX = 1_000;

export interface RunStore {
  /** A new run in `queued`, with a generated id and `createdAt`. */
  create(input: NewRun): Promise<Run>;
  get(runId: string): Promise<Run | null>;
  /**
   * Newest first, at most `RUN_LIST_READ_MAX`; with `step`, only that step's runs (AI-949:
   * refine dispatch reads refines only).
   */
  listForTicket(projectId: string, ticketId: string, step?: RunStep): Promise<Run[]>;
  /** Runs in `queued` or `running` for the project. At most `RUN_LIST_READ_MAX` per status. */
  listActive(projectId: string): Promise<Run[]>;
  /**
   * The project's runs whose `endedAt` is within [from, to], newest first (AI-70). Reads at most
   * `limit` runs; an adapter may count other projects' runs toward it. `complete` is false when
   * the cap was reached, so some runs may be missing.
   */
  listEndedBetween(
    projectId: string,
    from: string,
    to: string,
    limit: number,
  ): Promise<{ runs: Run[]; complete: boolean }>;
  /**
   * Applies the patch atomically, only if the run's status is one of `from` and, for a patch
   * that sets `mergeAttemptedSha`, it isn't already that value; `conflict` otherwise, `not_found` when there
   * is no such run.
   */
  update(runId: string, patch: RunPatch, from: readonly RunStatus[]): Promise<Run>;
}

// ── WatchdogQueue ───────────────────────────────────────────────────────────
// Delayed checks of runs at their deadline (ARCHITECTURE §7.1 run watchdog). One check per run:
// the queue delivers it to the control plane at `at`, which looks at the run once. Nothing is
// queued when no run is in flight, so nothing runs (no polling).

export const WatchdogCheck = z.object({
  runId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  /** When to deliver the check: the run's deadline. */
  at: Timestamp,
});
export type WatchdogCheck = z.infer<typeof WatchdogCheck>;

/**
 * Other delayed checks on the same queue. AI-181: whether a ticket is still in Verifying 2 hours after it entered (ADR-0114). AI-199: how a promote or rollback's workflow run
 * ended (ADR-0160). AI-588: the weekly system reviews' pass (ADR-0221), which queues the next one.
 * AI-720: whether Autopilot approves an epic breakdown once its grace period ends. AI-758: the
 * same for a milestone interview's draft (removed, ADR-0338). AI-894: an approved epic breakdown's
 * tickets, created in the background after Andy's approval returned (ADR-0300). AI-896: the same
 * for an approved plan change's milestones, epics and first tickets. AI-897: an accepted config
 * change's PR, opened after Andy's accept returned. AI-1088: a new project's baseline PRs, a held
 * accept's repair refine and a closed ticket's follow-ups, each after the user's action answered.
 */
const CheckSubject = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
/** AI-966: the most tries a settings apply gets after GitHub's API limit, the first included. */
export const SETTINGS_RETRY_ATTEMPTS_MAX = 5;
export const QueuedCheck = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("verifying"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    at: Timestamp,
  }),
  z.object({
    kind: z.literal("release"),
    projectId: CheckSubject,
    requestId: CheckSubject,
    at: Timestamp,
  }),
  z.object({ kind: z.literal("weekly_reviews"), at: Timestamp }),
  z.object({
    kind: z.literal("autopilot_draft"),
    projectId: CheckSubject,
    epicId: CheckSubject,
    at: Timestamp,
  }),
  // AI-917: every project dispatched again just after GitHub's API limit for the App resets.
  z.object({ kind: z.literal("github_limit"), at: Timestamp }),
  // AI-924: an Autopilot pass after an agent task couldn't be dispatched, once its limit resets.
  z.object({ kind: z.literal("autopilot_retry"), projectId: CheckSubject, at: Timestamp }),
  // AI-1082: a project's build-queue tick, run after the user's change answered. One per project
  // and second of `at`, so a burst of moves queues one tick.
  z.object({ kind: z.literal("dispatch"), projectId: CheckSubject, at: Timestamp }),
  // AI-1083: a project's Autopilot pass, run after a user's settings save answered. One per
  // project and second of `at`, like `dispatch`.
  z.object({ kind: z.literal("autopilot_pass"), projectId: CheckSubject, at: Timestamp }),
  // AI-1088: a new project's baseline PRs, opened after the create answered. One per project and
  // second of `at`.
  z.object({ kind: z.literal("baseline"), projectId: CheckSubject, at: Timestamp }),
  // AI-1088: the repair refine after a held question's accept answered, started as the accepting
  // actor's own Do all. No actor here: the step reads it from the accept's stored event. One per
  // ticket and second of `at`.
  z.object({
    kind: z.literal("held_accept"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    at: Timestamp,
  }),
  // AI-1088: what follows a ticket reaching Done or Cancelled (a platform fix's waiters, other
  // projects' Ready tickets it blocked), after the move answered. `wakeOwn` is false when the
  // move already woke the ticket's own project. One per ticket and second of `at`.
  z.object({
    kind: z.literal("ticket_closed"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    wakeOwn: z.boolean(),
    at: Timestamp,
  }),
  // AI-981: the hourly pass over open agent and session PRs, which queues the next one.
  z.object({ kind: z.literal("open_pr_pass"), at: Timestamp }),
  // AI-995: the same pass for one project, queued after its repo's settings were applied (its
  // required checks may have changed). One per project and minute of `at`.
  z.object({ kind: z.literal("open_pr_project"), projectId: CheckSubject, at: Timestamp }),
  // AI-987: the hourly stall check over every project, which queues the next one.
  z.object({ kind: z.literal("stall_check"), at: Timestamp }),
  // AI-894 (ADR-0300): an approved epic breakdown's tickets, created after Andy's approval returned.
  z.object({
    kind: z.literal("breakdown_approve"),
    projectId: CheckSubject,
    epicId: CheckSubject,
    at: Timestamp,
  }),
  // AI-896 (ADR-0300): an approved plan change's milestones, epics and first tickets, created
  // after Andy's approval returned.
  z.object({ kind: z.literal("plan_approve"), projectId: CheckSubject, at: Timestamp }),
  // AI-897 (ADR-0300): an accepted config change's PR, opened after Andy's accept returned.
  z.object({
    kind: z.literal("config_accept"),
    projectId: CheckSubject,
    changeId: CheckSubject,
    at: Timestamp,
  }),
  // AI-966: a project's platform GitHub settings applied again after GitHub's API limit resets;
  // `attempt` is the try this delivery makes (the first apply is 1), so the wait can grow.
  z.object({
    kind: z.literal("settings_retry"),
    projectId: CheckSubject,
    attempt: z.number().int().min(2).max(SETTINGS_RETRY_ATTEMPTS_MAX),
    at: Timestamp,
  }),
  // AI-1059: a project's automatic platform files update tried once more after it failed for a
  // cause that clears on its own (GitHub's API limit, a red default branch). One per project and
  // minute of `at`; the retry itself queues none.
  z.object({ kind: z.literal("update_retry"), projectId: CheckSubject, at: Timestamp }),
  // AI-1141: the source repo's ruleset check after a merge (does the PR change the ruleset?),
  // run on the queue so it retries until it has read the PR's changed files. One per PR.
  z.object({
    kind: z.literal("source_ruleset"),
    number: z.number().int().positive(),
    mergeSha: z.string().regex(/^[0-9a-f]{40}$/),
    at: Timestamp,
  }),
]);
export type QueuedCheck = z.infer<typeof QueuedCheck>;

export interface WatchdogQueue {
  /**
   * Queues the run's check for delivery at `at`. Idempotent by run ID: a second call for the
   * same run queues nothing and returns "duplicate", so a run has at most one check.
   */
  schedule(check: WatchdogCheck): Promise<"scheduled" | "duplicate">;
  /**
   * Queues one of the other checks for delivery at `at`. Idempotent per subject and time, as
   * `queuedCheckKey` names it: e.g. a Verifying check per ticket and second of `at`.
   */
  scheduleCheck(check: QueuedCheck): Promise<"scheduled" | "duplicate">;
}

/** Builds one kind's key from the check, its `at` second (rounded up) and its `at` minute. */
type CheckKeys = {
  [K in QueuedCheck["kind"]]: (
    check: Extract<QueuedCheck, { kind: K }>,
    second: number,
    minute: number,
  ) => string;
};

// A table, not a switch, so a new kind keeps one line here (AI-1083: the switch hit the
// complexity cap).
const CHECK_KEYS: CheckKeys = {
  verifying: (c, second) => `verifying-${c.ticketId}-${second}`,
  release: (c, second) => `release-${c.requestId}-${second}`,
  weekly_reviews: (_c, second) => `weekly-reviews-${second}`,
  autopilot_draft: (c, second) => `autopilot-draft-${c.epicId}-${second}`,
  // One per project and minute: a burst of failed dispatches queues one pass.
  autopilot_retry: (c, _second, minute) => `autopilot-retry-${c.projectId}-${minute}`,
  dispatch: (c, second) => `dispatch-${c.projectId}-${second}`,
  autopilot_pass: (c, second) => `autopilot-pass-${c.projectId}-${second}`,
  baseline: (c, second) => `baseline-${c.projectId}-${second}`,
  held_accept: (c, second) => `held-accept-${c.ticketId}-${second}`,
  ticket_closed: (c, second) => `ticket-closed-${c.ticketId}-${second}`,
  github_limit: (_c, _second, minute) => `github-limit-${minute}`,
  open_pr_pass: (_c, second) => `open-pr-pass-${second}`,
  open_pr_project: (c, _second, minute) => `open-pr-project-${c.projectId}-${minute}`,
  stall_check: (_c, second) => `stall-check-${second}`,
  breakdown_approve: (c, second) => `breakdown-approve-${c.epicId}-${second}`,
  plan_approve: (c, second) => `plan-approve-${c.projectId}-${second}`,
  config_accept: (c, second) => `config-accept-${c.changeId}-${second}`,
  // One per project, try and minute: repos limited in one apply queue one retry.
  settings_retry: (c, _second, minute) => `settings-retry-${c.projectId}-${c.attempt}-${minute}`,
  update_retry: (c, _second, minute) => `update-retry-${c.projectId}-${minute}`,
  // One per PR, whatever the time: a webhook redelivery queues no second check.
  source_ruleset: (c) => `source-ruleset-${c.number}`,
};

/** The idempotency key of a queued check (also its task name on the queue). */
export function queuedCheckKey(check: QueuedCheck): string {
  const ms = Date.parse(check.at);
  const key = CHECK_KEYS[check.kind] as (c: QueuedCheck, second: number, minute: number) => string;
  return key(check, Math.ceil(ms / 1000), Math.floor(ms / 60_000));
}

// ── QuotaSource ──────────────────────────────────────────────────────────────

export interface QuotaSource {
  /** Latest reading per window for the provider; empty when unknown. */
  latest(provider: ProviderKey): Promise<QuotaReading[]>;
}

export interface QuotaStore extends QuotaSource {
  /** Replaces the stored reading for each reading's provider and window. */
  save(readings: QuotaReading[]): Promise<void>;
  /**
   * Andy's clear (AI-74), atomically: marks each named reading discarded and records a clear for
   * it, but only while it is still the stored reading for its window (same `takenAt`) and not
   * already discarded. Returns the clears made; empty when none applied, e.g. a second clear.
   */
  discard(
    provider: ProviderKey,
    readings: { window: QuotaWindow; takenAt: string }[],
    by: QuotaDiscard,
  ): Promise<QuotaClear[]>;
  /** Clears made at or after `since` (ISO), newest first, at most `limit`. */
  clearsSince(provider: ProviderKey, since: string, limit: number): Promise<QuotaClear[]>;
}

/** A clear's id: one per reading, so a reading can be cleared at most once (AI-74). */
export function quotaClearId(provider: ProviderKey, window: QuotaWindow, takenAt: string): string {
  return `${provider}_${window}_${takenAt}`;
}

// ── OAuthGrantStore ──────────────────────────────────────────────────────────
// Short-lived credentials issued by the MCP OAuth server (ADR-0039: MCP OAuth facade):
// authorization codes, access tokens and refresh tokens. Callers key each grant by a hash
// of the token, so the store never holds a usable credential.

export const OAuthGrantKind = z.enum(["code", "access", "refresh"]);
export type OAuthGrantKind = z.infer<typeof OAuthGrantKind>;

export const OAuthGrant = z.object({
  kind: OAuthGrantKind,
  /** The OAuth client (a client ID metadata document URL). */
  clientId: z.string().min(1),
  /** Who approved the grant; re-checked against the allow-list on every use. */
  email: z.string().min(1),
  uid: z.string().min(1),
  /** The protected resource (MCP endpoint URL) the grant is for. */
  resource: z.url(),
  scope: z.string(),
  /** Code only: the redirect URI and PKCE S256 challenge it was issued for. */
  redirectUri: z.string().nullable(),
  codeChallenge: z.string().nullable(),
  expiresAt: Timestamp,
});
export type OAuthGrant = z.infer<typeof OAuthGrant>;

export interface OAuthGrantStore {
  put(key: string, grant: OAuthGrant): Promise<void>;
  /** The grant, or null when missing or expired. */
  get(key: string): Promise<OAuthGrant | null>;
  /**
   * Removes and returns the grant atomically (null when missing or expired), so codes are
   * single-use even under concurrent requests.
   */
  take(key: string): Promise<OAuthGrant | null>;
}

/** Pages of 100 PR comments `reviewComment` reads at most (ADR-0028). */
export const REVIEW_COMMENT_PAGES = 3;
/** The login review workflows comment as. */
export const REVIEW_BOT_LOGIN = "github-actions[bot]";
/**
 * AI-982 (ADR-0481): the label the control App puts on an agent PR when it filed the review's
 * leftover should-fix and question findings as follow-up tickets. The review workflow passes the
 * check on it only when the App added it; it is removed on the next push.
 */
export const REVIEW_DEFERRED_LABEL = "review-deferred";
/** AI-982: starts the control App's PR comment naming the follow-up tickets. */
export const REVIEW_DEFERRED_MARKER = "<!-- review-deferred -->";

/** At most this many commits per `listCommitsBetween` (ADR-0028); a release past it is cut. */
export const RANGE_COMMITS_MAX = 100;

// ── CodeHost ─────────────────────────────────────────────────────────────────
// The code host through our App (ARCHITECTURE §6). v1.x: GitHub App. Grows with the slices
// that need it (workflow dispatch: M1.6a; PR/check reads for the watchdog: M1.6b).

/** What `CodeHost.updateBranch` did (AI-388). */
export type UpdateBranchResult = "updated" | "conflict" | "head_moved";

/** What `createReleaseTag` did, and the commit the tag points at. */
export type ReleaseTagResult =
  { result: "created"; sha: string } | { result: "exists"; sha: string | null };

export interface CodeHost {
  /** The repo, or null when it doesn't exist or our App isn't installed on it. */
  getRepo(fullName: string): Promise<Repo | null>;
  /** Repos the App is installed on (at most 100), sorted by name. */
  listInstalledRepos(): Promise<Repo[]>;
  /**
   * A token for one repo with contents + pull requests write, valid about an hour; null when
   * the App isn't installed there. Callers decide who may get one (ADR-0043).
   */
  issueRepoToken(fullName: string): Promise<RepoToken | null>;
  /**
   * Starts `workflow` (a file name in the repo's workflow directory) on the default branch with
   * string inputs. Null when the App isn't installed on the repo.
   */
  dispatchWorkflow(
    fullName: string,
    workflow: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatch | null>;
  /** Null when the run or the repo isn't known. */
  getWorkflowRun(fullName: string, runId: string): Promise<WorkflowRun | null>;
  /**
   * The end of a workflow run's log, at most `maxChars` characters (AI-647: a failed agent task's
   * log for its chat): its first failed job's log, else its last job's. Null when the run, the
   * repo or a log isn't there. Untrusted text: the task's own tools wrote it.
   */
  workflowRunLog(fullName: string, runId: string, maxChars: number): Promise<string | null>;
  /** Asks the code host to stop the run; a finished or unknown run is a no-op. */
  cancelWorkflowRun(fullName: string, runId: string): Promise<void>;
  /** Null when the pull request or the repo isn't known. */
  getPullRequest(fullName: string, number: number): Promise<PullRequest | null>;
  /** The PR's description and who merged it when (AI-159); null when the PR or repo isn't known. */
  getPullRequestDetails(fullName: string, number: number): Promise<PullRequestDetails | null>;
  /**
   * Rewrites a PR's description (AI-665: the summary card): reads the whole description, passes it
   * to `edit`, and writes what `edit` returns only when it differs. `missing` when the repo or PR
   * isn't known or the App isn't installed; `skipped` when `edit` returned null or the description
   * couldn't be read whole. Untrusted text either way: `edit` must treat it as data.
   */
  editPullRequestBody(
    fullName: string,
    number: number,
    edit: (body: string) => string | null,
  ): Promise<"written" | "unchanged" | "missing" | "skipped">;
  /**
   * AI-881: turns an open PR into a draft (`draft: true`) or marks it ready for review. `missing`
   * when the repo or PR isn't known, the App isn't installed, or the PR isn't open; `unchanged`
   * when it already is so. Optional: hosts without it leave PRs as they are.
   */
  setPullRequestDraft?(
    fullName: string,
    number: number,
    draft: boolean,
  ): Promise<"written" | "unchanged" | "missing">;
  /** Empty and complete when the repo isn't known. */
  listChangedFiles(fullName: string, number: number): Promise<Listing<ChangedFile>>;
  /**
   * The PR's changed files with their patches (AI-991), from as many pages as `listChangedFiles`
   * reads. Empty and complete when the repo isn't known. Untrusted text.
   */
  listChangedPatches(fullName: string, number: number): Promise<Listing<ChangedPatch>>;
  /**
   * Whether merging the PR into the default branch now would change no file (AI-991: its change
   * is already there): the host's trial merge of head `expectedHeadSha` onto the default branch's
   * current tip has that tip's own content. Null when that can't be shown: no trial merge yet or
   * a stale one, a conflict, a moved head, a PR not into the default branch, an unknown repo or PR.
   */
  mergeChangesNothing(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<boolean | null>;
  /**
   * The latest result per check on a commit. With `names`, only checks of those names are read
   * (AI-530): a busy commit carries hundreds of runs, but a verdict needs only its required ones.
   */
  listHeadChecks(
    fullName: string,
    sha: string,
    names?: readonly string[],
  ): Promise<Listing<HeadCheck>>;
  /**
   * The end of a completed check run's log, at most `maxChars` characters (AI-443): the job's log
   * when the host keeps one, else the check's own summary; null when there is neither. Untrusted
   * text: a PR's code wrote it.
   */
  checkLog(fullName: string, checkId: number, maxChars: number): Promise<string | null>;
  /**
   * Asks the code host to run a completed check again on the same commit (AI-595: the merge
   * queue re-runs a red default branch's failed check once). True when a re-run started; false
   * when the host refused it (another app's check, its run still busy, unknown repo or check).
   */
  rerunCheck(fullName: string, checkId: number): Promise<boolean>;
  /**
   * Posts a check on commit `sha` with the App's identity (AI-885: the `task-evals` check); a
   * later post of the same name replaces it on the host's view. Throws for a check that fails
   * `CommitCheck` or a sha that isn't a full commit id. False when the repo isn't known or the App
   * isn't installed.
   */
  postCheck(fullName: string, sha: string, check: CommitCheck): Promise<boolean>;
  /**
   * The newest comment on a pull request that a review workflow (`github-actions[bot]`) wrote and
   * that starts with `marker` (AI-831: the review's findings for a fix run), its last `maxChars`
   * characters; null when there is none, or the repo or PR isn't known. Reads at most
   * `REVIEW_COMMENT_PAGES` pages of comments. Untrusted text: the review read the PR's code.
   */
  reviewComment(
    fullName: string,
    number: number,
    marker: string,
    maxChars: number,
  ): Promise<string | null>;
  /**
   * AI-982 (ADR-0481): posts `comment` on the pull request, then puts the `REVIEW_DEFERRED_LABEL`
   * on it, which re-runs its adversarial review check to pass on the findings the comment defers.
   * Only that label: this port can't add Andy's override labels. False when the repo or PR isn't
   * known or the App isn't installed. Throws on any other host error.
   */
  markReviewDeferred(fullName: string, number: number, comment: string): Promise<boolean>;
  /**
   * The first notes (at most 50) a check left on its run (AI-548: the merge card reads CI's
   * changed-line coverage from one); null when the repo or check isn't known.
   */
  checkAnnotations(fullName: string, checkId: number): Promise<CheckAnnotation[] | null>;
  /** The checks `branch` requires before a merge; empty when none are configured. */
  listRequiredChecks(fullName: string, branch: string): Promise<RequiredCheck[]>;
  listPullRequestCommits(fullName: string, number: number): Promise<Listing<PullRequestCommit>>;
  /** The file's text at `ref`; null when there is no such file. */
  readFile(fullName: string, path: string, ref: string): Promise<string | null>;
  /**
   * Names of the files directly in `dir` at `ref` (no subfolders), sorted; null when the repo or
   * the folder doesn't exist (AI-142).
   */
  listFiles(fullName: string, dir: string, ref: string): Promise<string[] | null>;
  /**
   * Paths of every file at `ref`, in every folder, sorted (AI-436: the refine chat's file list);
   * `truncated` when the host cut the list. Null when the repo or the ref doesn't exist.
   */
  listTree(fullName: string, ref: string): Promise<{ paths: string[]; truncated: boolean } | null>;
  /**
   * Squash-merges with the App's identity, only if the head is still `expectedHeadSha`. Throws
   * when the host refuses (conflict, branch rules, a moved head). Resolves to the squash
   * commit's sha, or null when the host didn't report one.
   */
  mergePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<string | null>;
  /**
   * Whether commit `head` already contains `base` (a branch or commit): true when `head` is
   * ahead of it or the same. Null when the repo or a ref isn't known.
   */
  headContains(fullName: string, head: string, base: string): Promise<boolean | null>;
  /**
   * Merges the default branch into the PR's branch with the App's identity (a merge commit, never
   * a rebase), only if its head is still `expectedHeadSha` (AI-388: the merge queue's own sync).
   * `conflict`: the merge isn't clean; `head_moved`: the head changed first. Throws for any other
   * refusal, or when the App isn't installed.
   */
  updateBranch(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<UpdateBranchResult>;
  /**
   * A fingerprint of the PR's own changes against its base (AI-388): each changed path, its old
   * path and its patch, with hunk line numbers left out, so merging an unrelated default branch in
   * keeps it. Null when the host can't show every patch (too many files, a binary or huge file):
   * callers treat that as changed.
   */
  diffDigest(fullName: string, number: number): Promise<string | null>;
  /**
   * The commits `head` has that `base` lacks, oldest first, at most `RANGE_COMMITS_MAX`
   * (`complete` false past it), and how the two relate (AI-169: M6.8). Null when the repo, the
   * App's install or a commit isn't known.
   */
  listCommitsBetween(fullName: string, base: string, head: string): Promise<CommitRange | null>;
  /**
   * Commits one file on a new branch cut from the default branch, with the App's identity, and
   * opens a pull request into the default branch (AI-107). Null when the App isn't installed.
   * Throws when the branch already exists or the host refuses.
   */
  proposeFile(fullName: string, proposal: FileProposal): Promise<ProposedPullRequest | null>;
  /**
   * Opens a pull request that reverts merged pull request `number` into the default branch, with
   * the App's identity and the given title and body (AI-947: a change whose record read `worse`).
   * The App's own branch and commit, opened as a draft so nothing merges it on its own. Null when the App isn't installed or the
   * PR isn't known. Throws when the host refuses (not merged, a revert that doesn't apply).
   */
  revertPullRequest(
    fullName: string,
    number: number,
    text: { title: string; body: string },
  ): Promise<ProposedPullRequest | null>;
  /**
   * Open pull requests into the default branch whose head branch is in the same repo and starts
   * with `headPrefix` (AI-484: an open brief PR), newest first, read from at most the 500 newest
   * open PRs. Null when the App isn't installed.
   */
  listOpenPullRequests(fullName: string, headPrefix: string): Promise<ProposedPullRequest[] | null>;
  /**
   * Commits files on an existing docs PR branch (AI-740: a later section edit joins the open
   * docs PR), each its own commit, with the App's identity; a null `content` deletes the file.
   * False when the App isn't installed. Throws when the branch is missing or the host refuses.
   */
  commitDocs(fullName: string, commit: DocsCommit): Promise<boolean>;
  /**
   * Open pull requests into the default branch, any head, newest first (AI-730), from at most the
   * 100 newest open PRs (`complete` false when there are more). Null when the App isn't installed.
   */
  listOpenPullRequestSummaries(fullName: string): Promise<Listing<OpenPullRequest> | null>;
  /**
   * Comments `comment` on an open pull request the App proposed, closes it, then deletes its head
   * branch (AI-633: a newer baseline update replaces a stale one). Refused (false), with nothing
   * written, unless the PR is open, its head is a branch in this repo still at `expectedHeadSha`,
   * and every commit on it is the App's own. False too when the repo isn't known. Deleting the
   * branch is best effort.
   */
  closeProposal(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean>;
  /**
   * Commits the project baseline's files in one commit on a new `baseline/<x>` branch cut from
   * the default branch, with the App's identity, and opens a pull request into the default
   * branch (AI-113). Null when the App isn't installed. Throws when the repo is empty, the branch
   * already exists or the host refuses; a branch this call created is deleted again.
   */
  /**
   * Closes an open pull request, then comments `comment` on it, best effort (AI-991: an unowned PR
   * whose change is on the default branch or that a newer one replaces). A failed close throws
   * before any comment, so a retry never repeats it. Its head branch is never deleted.
   * Refused (false), with nothing written, unless the PR is open, its head is a branch in this
   * repo and still at `expectedHeadSha`. False too when the repo isn't known.
   */
  closePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean>;
  proposeFiles(fullName: string, proposal: BaselineProposal): Promise<ProposedPullRequest | null>;
  /**
   * What the App's installation on the repo has accepted (AI-563): whether it may write workflow
   * files, and where the owner accepts new permissions. Null when the App isn't installed.
   */
  appAccess(fullName: string): Promise<AppAccess | null>;
  /**
   * One read of a repo setting for the baseline report (AI-113): `subpath` is the code host's API
   * path under the repo (e.g. `rulesets`, `labels/x`; "" is the repo itself), read with the
   * App's identity. Answers the host's status, so a refused read (401/403: the App has no
   * administration permission) is told apart from a missing one (404). Null when the App isn't
   * installed. Read-only; throws for a subpath with `..`, a leading `/` or other unsafe text.
   */
  readRepoSetting(fullName: string, subpath: string): Promise<RepoSettingRead | null>;
  /**
   * One write of a repo setting with the App's identity (AI-429, ADR-0173: the baseline settings
   * rollout). Only the writes `assertSettingWrite` allows; throws for anything else. Answers the
   * host's status (403: the App has no administration permission). Null when the App isn't
   * installed.
   */
  writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ): Promise<RepoSettingRead | null>;
  /**
   * Writes the agent token (AI-565, ADR-0212) as secret `CLAUDE_CODE_OAUTH_TOKEN` on the repo
   * (`repo`) or on its `agent` environment (`environment`), sealed with the host's public key
   * for that target, with the App's identity. The secret name and environment are fixed: no
   * other secret can be written. The value is never logged or returned. Answers `refused` with
   * the host's status (403: the App lacks Secrets or Environments write), `no_environment` when
   * the repo has no `agent` environment. Null when the App isn't installed.
   */
  writeAgentToken(
    fullName: string,
    target: AgentTokenTarget,
    value: string,
  ): Promise<AgentTokenWrite | null>;
  /**
   * The repo's open high and critical dependency security alerts (AI-498): one page of at most
   * 100, read with the App's identity. `no_permission` when the App
   * lacks the alerts read grant; `alerts_off` when the repo has alerts turned off. Null when the
   * repo or the App's install isn't known.
   */
  listDependencyAlerts(fullName: string): Promise<DependencyAlertListing | null>;
  /**
   * The default branch's last container image scan findings (AI-618): the newest unexpired
   * `image-scan-packages` artifact from a default-branch run, read with the App's identity
   * (Actions read). Null when the repo or the App's install isn't known.
   */
  listImageScanFindings(fullName: string): Promise<ImageScanListing | null>;
  /** The branch's tip commit; null when the branch, the repo or the App's install is missing. */
  branchSha(fullName: string, branch: string): Promise<string | null>;
  /**
   * Creates the release tag `tag` (`vMAJOR.MINOR.PATCH`) at `sha` with the App's identity
   * (AI-416, ADR-0168: the baseline CLI's tag on merge). `exists` when that tag is already there
   * (tags never move), with the commit it points at (null when the host can't say). Throws for
   * any other name or sha, or when the App isn't installed.
   */
  createReleaseTag(fullName: string, tag: string, sha: string): Promise<ReleaseTagResult>;
}

// ── CodeHostConnectionStore ──────────────────────────────────────────────────
// The one connection to our App (ADR-0043). Saved once by the setup flow; read by everything
// that talks to the code host.

export interface CodeHostConnectionStore {
  get(): Promise<CodeHostConnection | null>;
  /** Saves the first connection; "exists" (and nothing written) when one is already saved. */
  save(connection: CodeHostConnection): Promise<"saved" | "exists">;
}

// ── CodeEventLog ─────────────────────────────────────────────────────────────
// Webhook deliveries from the code host, recorded once each (ADR-0041). Later slices react to
// them (Run completion, PR outcome).

export type RecordResult = "recorded" | "duplicate";

export interface CodeEventLog {
  /**
   * Stores the event under its delivery ID, atomically. A delivery ID seen before is a no-op
   * that returns "duplicate" and leaves the first record unchanged (replays, redeliveries).
   */
  record(event: CodeHostEvent): Promise<RecordResult>;
  get(deliveryId: string): Promise<CodeHostEvent | null>;
}

// ── Plain interfaces (no contract suite yet) ─────────────────────────────────

export interface Notice {
  title: string;
  body: string;
  urgency: z.infer<typeof Urgency>;
  link?: string;
}

export interface Notifier {
  notify(notice: Notice): Promise<void>;
}

export interface Deployer {
  promote(projectRef: string, imageDigest: string): Promise<{ releaseRef: string }>;
  rollback(projectRef: string, releaseRef: string): Promise<void>;
}

// ── Evaluator ────────────────────────────────────────────────────────────────
// Agent evals (M1.17: Agent evals v1, ADR-0040, ADR-0086): each case is an input plus
// deterministic checks on the agent's structured output. Thresholds live with the caller.

/** One case's outcome. `failures` are fixed evaluator messages, never model text. */
export const EvalCaseResult = z
  .object({
    caseId: z.string().min(1),
    /** `ran`: checks applied. `error`: no usable output. `skipped`: the run stopped first (quota). */
    status: z.enum(["ran", "error", "skipped"]),
    /** True only when the case ran and every check passed. */
    passed: z.boolean(),
    /** Input tokens of the agent's first model request (its loaded context); null when unknown. */
    inputTokens: z.number().int().nonnegative().nullable(),
    failures: z.array(z.string()),
  })
  .refine((r) => r.passed === (r.status === "ran" && r.failures.length === 0), {
    message: "passed means ran with no failures",
  });
export type EvalCaseResult = z.infer<typeof EvalCaseResult>;

export interface EvalSuiteRun {
  suite: string;
  /** One result per requested case, in request order. */
  cases: EvalCaseResult[];
  /** Highest subscription quota used (%) any case reported; null: none did; absent: not read. */
  quotaPct?: number | null;
}

export interface EvalRunOptions {
  caseIds: string[];
  /** Hard cap (ADR-0028): more cases than this is refused before anything runs. */
  maxCases: number;
}

export class EvalCapError extends Error {
  override readonly name = "EvalCapError";
}

export interface Evaluator {
  score(suite: string, model: string): Promise<{ score: number; details?: unknown }>;
  /** Runs each case once (no retries). Rejects with EvalCapError above `maxCases`. */
  runSuite(suite: string, options: EvalRunOptions): Promise<EvalSuiteRun>;
}

export interface CostEvent {
  runId: string;
  provider: z.infer<typeof ProviderKey>;
  costUsd: number;
  isEstimate: boolean;
}

export interface Telemetry {
  recordCost(event: CostEvent): void;
}

export * from "./exports.gen";
