import { z } from "zod";
import { CostTotals } from "../entities/cost";
import {
  Assumption,
  EpicOutcome,
  AutoMerge,
  MergeModeChoice,
  EnvironmentPolicy,
  DeployKind,
  DeployKindChoice,
  ProjectSpendCaps,
  DorStatus,
  Id,
  MilestoneId,
  NeedsYouReason,
  Project,
  QueuedStep,
  DefaultWorker,
  Worker,
  Question,
  questionFormatFields,
  QuestionChoice,
  QuestionStatus,
  Run,
  ScopeList,
  TouchesInput,
  Stage,
  Ticket,
  TicketOverridesInput,
  TicketScoreFields,
  TicketVerification,
  Timestamp,
  type AnsweredVia,
  type AdrHoldRequest,
  type AdrHoldResult,
  type EventActor,
  type TicketEvent,
  projectDispatchPatch,
  projectNotifyPatch,
  projectRefineChatPatch,
  projectOnboardingPatch,
} from "../entities";
import { projectAlertPatch } from "../entities/alert-tickets";
import { projectAutoPlanPatch } from "../entities/auto-plan";
import { projectOwnWorkflowPatch } from "../entities/own-workflow";
import { projectSectionPatch } from "../entities/sections";
import { projectSectionChatPatch } from "../entities/section-chat";
import { projectPlanChangePatch } from "../entities/plan-change";
import { projectSystemReviewPatch } from "../entities/system-review";
import { projectCheckCommandPatch } from "../entities/check-commands";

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
  /** AI-1198: the ticket it came from, by key or id in the same project; stored as its id. */
  sourceTicketId: Id.nullable().default(null),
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
  sourceTicketId: true,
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
  liveCheck: true,
  webFindings: true,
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
    /** AI-1198: by key or id in the same project; `TicketService.update` stores its id. */
    sourceTicketId: Id.nullable().optional(),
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
  })
    // AI-1246: its time cap, so a task past it shows as stuck, not running. Absent: not read.
    // AI-1495: since when it waits for a machine, so it doesn't show as running. Absent: not read.
    .extend({
      deadline: Run.shape.deadline.optional(),
      runnerWaitSince: Timestamp.nullish(),
    })
    .nullable(),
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
 * sets it; a caller's `cost` is dropped and the question waits for Andy (`no_cost_rating`). A
 * choice's `effect` moves the ticket on Andy's answer (AI-1221), so only a build's hand-off sets
 * it: a caller's is dropped too.
 */
export const AskedQuestion = NewQuestion.omit({ cost: true }).extend({
  choices: z.array(QuestionChoice.omit({ effect: true })).default([]),
});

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
  defaultWorker: DefaultWorker.optional(),
  environments: EnvironmentPolicy.optional(),
  deployKind: DeployKind.optional(),
  ...projectOwnWorkflowPatch,
  ...projectCheckCommandPatch,
  ...projectAlertPatch,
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
  dispatchPriority: true,
  paused: true,
  milestonesInOrder: true,
  autoBuildMaxSize: true,
  defaultWorker: true,
  emailNotifications: true,
  environments: true,
  deployKind: true,
  checkCommands: true,
  e2eCommand: true,
  alertIdentity: true,
  spendCaps: true,
})
  // AI-1515: `own-workflow` is stored but can't be picked yet.
  .extend({ deployKind: DeployKindChoice.optional() });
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
  /**
   * Only tickets whose `blockedBy` holds this key (AI-1286: the held hand-off steps a closed
   * ticket may release), read by one array-contains filter without the rest of the project; the
   * other filters apply in memory then.
   */
  blockedBy: z.string().min(1).max(100).optional(),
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
