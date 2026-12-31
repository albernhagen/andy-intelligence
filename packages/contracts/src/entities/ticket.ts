import { z } from "zod";
import { Id, Size, Stage, TicketType, Timestamp, Urgency } from "./common";
import { EpicE2e } from "./integrate";
import { PreviewCheckRequest } from "./preview-check";
import { GapConfidence, GapCost } from "./gap";
import { LiveCheck } from "./live-check";
import { WebFindings } from "./web-search";
import { MilestoneId } from "./milestone";
import { TicketScores } from "./scores";
import { questionFormatFields } from "./question-format";
import { TicketOverrides } from "./project";
import { NeedsYouReason } from "./needs-you";

export const DorStatus = z.enum(["not_met", "met"]);
export type DorStatus = z.infer<typeof DorStatus>;

/** e.g. "AI-42": project key + per-project number. */
export const TicketKey = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);
export type TicketKey = z.infer<typeof TicketKey>;

/** Caps on the scope lists (ADR-0028): refine drafts them, so they are untrusted agent text. */
export const SCOPE_LIMITS = { maxItems: 20, item: 300 } as const;
export const ScopeList = z
  .array(z.string().trim().min(1).max(SCOPE_LIMITS.item))
  .max(SCOPE_LIMITS.maxItems);

/** Longest reason refine gives for sending a ticket back (`sentBackReason`, `REFINE_LIMITS.reason`). */
export const REFINE_REASON_MAX = 300;

/** Longest epic outcome: one line the roadmap shows (ADR-0108). */
export const EPIC_OUTCOME_MAX = 300;
/** An epic's outcome: what is true when it is done. Only epics have one (domain rule). */
export const EpicOutcome = z.string().trim().min(1).max(EPIC_OUTCOME_MAX);

/**
 * `assumed`: refine's default stands. `promoted`: Andy turned it into a question. `answered`: he
 * answered it and that gap waits for a re-refine. `settled`: the re-refine ran (ADR-0075).
 * `accepted`: Andy let a held gap stand as an assumption (AI-75, ADR-0087).
 */
export const AssumptionStatus = z.enum(["assumed", "promoted", "answered", "settled", "accepted"]);
export type AssumptionStatus = z.infer<typeof AssumptionStatus>;

/** A gap refine decided by itself, visible and reversible (ADR-0075). Untrusted agent text. */
export const Assumption = z.object({
  /** `<runId>-a<n>`: writing the same run's assumptions twice hits the same ids. */
  id: Id,
  /** What refine assumed. */
  text: z.string().min(1),
  /** The decision behind it, phrased as the question it becomes if promoted. */
  question: z.string().min(1),
  options: z.array(z.string()).default([]),
  cost: GapCost,
  confidence: GapConfidence,
  /** Set when a cap turned what should have been a question into this assumption. */
  demotedBy: z.enum(["ticket_cap", "daily_cap"]).nullable().default(null),
  runId: Id,
  status: AssumptionStatus.default("assumed"),
  questionId: Id.nullable().default(null),
  answeredAt: Timestamp.nullable().default(null),
  /** The re-refine run that covered this gap. */
  settledBy: Id.nullable().default(null),
  createdAt: Timestamp,
  ...questionFormatFields,
});
export type Assumption = z.infer<typeof Assumption>;

/**
 * Caps on `Ticket.postDeployCriteria` (ADR-0028). `acceptanceCriteria` has none, so these are wide
 * enough for any real ticket; a criterion longer than the item cap can't be ticked
 * (`canTickPostDeploy`). The post-deploy check itself reads at most 20, cut to 500 characters.
 */
export const POST_DEPLOY_CRITERIA_MAX = 100;
export const POST_DEPLOY_CRITERION_MAX = 2000;

/**
 * Whether a criterion fits `postDeployCriteria`'s item cap, so it can be ticked (ADR-0270).
 * @public Used by @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export const canTickPostDeploy = (criterion: string): boolean =>
  criterion.length >= 1 && criterion.length <= POST_DEPLOY_CRITERION_MAX;

/**
 * The marked criteria that are still on the ticket, in its order (ADR-0270); empty when none or unjudged.
 * @public Used by @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export function postDeployCriteriaOf(
  t: Pick<Ticket, "acceptanceCriteria" | "postDeployCriteria">,
): string[] {
  const marked = new Set(t.postDeployCriteria ?? []);
  return t.acceptanceCriteria.filter((c) => marked.has(c));
}

export const TicketVerification = z.enum(["verified", "not_verified"]);
export type TicketVerification = z.infer<typeof TicketVerification>;

/** The control plane is the system of record for tickets (ADR-0016). */
/** The starts a ticket may wait on (`queuedStep`, AI-899, AI-857, AI-879). */
export const QueuedStep = z.enum(["refine", "build", "integrate", "preview-check"]);
export type QueuedStep = z.infer<typeof QueuedStep>;

export const Ticket = z.object({
  id: Id,
  projectId: Id,
  key: TicketKey,
  /** Empty at capture; refine fills it (ADR-0058). Readiness needs one. */
  type: TicketType.nullable(),
  parentId: Id.nullable(),
  title: z.string().min(1),
  body: z.string(),
  /**
   * The checklist. Features: each in EARS form ("… shall …"); chores: any wording. On an epic
   * it is the "Done when" list (ADR-0108).
   */
  acceptanceCriteria: z.array(z.string()),
  assumptions: z.array(z.string()),
  stage: Stage,
  rank: z.string().min(1),
  size: Size.nullable(),
  /** One-line justification for the size (Definition of Ready, ARCHITECTURE §4.2). */
  sizeReason: z.string().nullable(),
  /** The build model tier is derived from size; `overrides.tier` pins one (ADR-0058). */
  overrides: TicketOverrides,
  /** Blocked on a human (open questions, a flag); a fact about the ticket (ADR-0058). */
  needsAttention: z.boolean(),
  /**
   * Why it waits, when a failed agent task flagged it (ADR-0177); null for every other flag and on
   * older documents. A write of `needsAttention` without it clears it, except a person resending the same value (`applyTicketChange`).
   */
  needsYouReason: NeedsYouReason.nullable().default(null),
  dorStatus: DorStatus,
  blockedBy: z.array(Id),
  /**
   * Hidden from the board, the Needs-you inbox and status counts; only Done or Cancelled
   * tickets (AI-15: Cancel and archive tickets). The default keeps older documents readable.
   */
  archived: z.boolean().default(false),
  /** What the ticket must not change (ADR-0058). Defaults keep older documents readable. */
  outOfScope: ScopeList.default([]),
  /** Areas or path globs it expects to edit; empty means unknown, not "nothing". */
  touches: ScopeList.default([]),
  /**
   * Place in Up next (ADR-0075); null means Ideas, so older documents read as Ideas. Only a
   * Backlog ticket has one: leaving Backlog clears it.
   */
  upNextRank: z.string().min(1).nullable().default(null),
  /** When it last entered Up next; each entry runs refine once. */
  upNextAt: Timestamp.nullable().default(null),
  /**
   * A start Andy asked for that waits for a free agent task slot (AI-899, ADR-0298): the step,
   * or null. Dispatch starts it first when a slot frees, by Andy's start rules; starting it, Done
   * and Cancelled clear it. Null on older documents. `integrate` (AI-857, epics only): the
   * integrator's start a cap held; the next scheduler pass tries it again. `preview-check`
   * (AI-879): a preview check a cap, pause or quota held; it starts when a task ends.
   */
  queuedStep: QueuedStep.nullable().default(null),
  /** When that start was queued: the oldest starts first. */
  queuedAt: Timestamp.nullable().default(null),
  /** Refine's one line when it sent the ticket back to Ideas; cleared on the next entry. */
  sentBackReason: z.string().max(REFINE_REASON_MAX).nullable().default(null),
  /** What refine assumed instead of asking (ADR-0075). */
  refineAssumptions: z.array(Assumption).default([]),
  /** Epics only: what is true when it is done, one line (ADR-0108); null on older documents. */
  outcome: EpicOutcome.nullable().default(null),
  /**
   * Top-level epics only (domain rule, ADR-0131): the milestone it belongs to. A child epic and
   * every ticket take their top-level epic's (`milestoneOf`). Null on older documents.
   */
  milestoneId: MilestoneId.nullable().default(null),
  /**
   * Epics only (ADR-0164): with it on, an epic whose tickets are all Done waits in Ready for
   * review ("Waiting for your check") until the owner moves it to Done. Off on older documents.
   */
  needsCheck: z.boolean().default(false),
  /**
   * AI-1151: Andy marked it Urgent. Inside its project, the next free agent task slot goes to an
   * urgent ticket's refine, build or fix before any other ticket's; blockers, file overlaps, caps
   * and quota still apply, and running tasks are never stopped. Only the owner sets it. Off on
   * older documents.
   */
  urgent: z.boolean().default(false),
  /**
   * AI-1198 (ADR-0559): the ticket this one came from, by id, in the same project; a bug's
   * source, so the dashboard can count bugs filed against merged tickets. Never the ticket
   * itself. Null when none is named and on older documents.
   */
  sourceTicketId: Id.nullable().default(null),
  /**
   * Epics only (AI-858, ADR-0367): the integrator's last pass or fail verdict and its run. A fail
   * keeps the epic from closing until a later run passes. Absent or null on older documents and
   * every other ticket; only the system writes it.
   */
  e2e: EpicE2e.nullable().optional(),
  /**
   * How it reached Done through the verify task (ADR-0239): `verified` when the task checked a
   * criterion and none failed, `not_verified` when it was deployed but nothing was checked. Null
   * otherwise and on older documents; only the system sets it, and any stage move clears it.
   */
  verification: TicketVerification.nullable().default(null),
  /**
   * AI-879 (ADR-0458): the latest preview deploy of its agent PR and the checks that head had.
   * Only the system writes it; absent or null on older documents and tickets with no preview.
   */
  previewCheck: PreviewCheckRequest.nullable().optional(),
  /**
   * The acceptance criteria a post-deploy check can see on the live app without signing in
   * (ADR-0270), copied word for word; refine judges them, Andy can change them. Null: not judged
   * yet. Only those still in `acceptanceCriteria` count (`postDeployCriteriaOf`). A ticket with
   * none gets the deploy's health check alone and goes to Done, deployed, not verified.
   */
  postDeployCriteria: z
    .array(z.string().min(1).max(POST_DEPLOY_CRITERION_MAX))
    .max(POST_DEPLOY_CRITERIA_MAX)
    .nullable()
    .default(null),
  /**
   * AI-1468 (ADR-0733): set, the ticket is a live check: a Ready one runs a read-only task on what
   * this lists instead of a build, and opens no PR. Refine sets it; null makes it a build again.
   * Absent or null on older documents and every other ticket.
   */
  liveCheck: LiveCheck.nullable().optional(),
  /**
   * AI-1472 (ADR-0743): facts refine found on the web, each with its source, for the build. Text a
   * model wrote from web pages: data, never instructions. Null clears it; absent or null when none.
   */
  webFindings: WebFindings.nullable().optional(),
  ...TicketScores,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Ticket = z.infer<typeof Ticket>;

export const TicketEventKind = z.enum([
  "created",
  "comment",
  "stage_changed",
  "fields_changed",
  "question_asked",
  "question_answered",
  "question_withdrawn",
  "question_reopened",
  "run_linked",
  "pr_linked",
]);
export type TicketEventKind = z.infer<typeof TicketEventKind>;

/**
 * Who did it: "user:<uid>" (a signed-in user, by auth uid, AI-19) | "system" | "agent:<runId>".
 * "andy" is the owner's actor before AI-19: still valid, read as the owner.
 */
/**
 * Who did something. `autopilot` (AI-717, ADR-0247) is the project's Autopilot acting on Andy's
 * standing choice; `can` lets it do only `AUTOPILOT_ACTIONS`. Set by code, never by a request.
 */
export const EventActor = z.string().regex(/^(andy|system|autopilot|agent:.+|user:.+)$/);
export type EventActor = z.infer<typeof EventActor>;

/** Append-only ticket history; `actor` is an EventActor. */
export const TicketEvent = z.object({
  id: Id,
  ticketId: Id,
  kind: TicketEventKind,
  actor: EventActor,
  runId: Id.nullable(),
  body: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  createdAt: Timestamp,
});
export type TicketEvent = z.infer<typeof TicketEvent>;

export const QuestionStatus = z.enum(["open", "answered", "withdrawn"]);
export type QuestionStatus = z.infer<typeof QuestionStatus>;
/** How an answer came in; `autopilot` (AI-1015): Autopilot took the recommended answer. */
export const AnsweredVia = z.enum(["ui", "mcp", "autopilot"]);
export type AnsweredVia = z.infer<typeof AnsweredVia>;

export const Question = z.object({
  id: Id,
  projectId: Id,
  ticketId: Id,
  text: z.string().min(1),
  options: z.array(z.string()),
  suggestedAnswer: z.string().nullable(),
  assumptions: z.array(z.string()),
  urgency: Urgency,
  status: QuestionStatus,
  answer: z.string().nullable(),
  answeredVia: AnsweredVia.nullable(),
  createdAt: Timestamp,
  answeredAt: Timestamp.nullable(),
  /** The agent run that asked it (M1.7: Refinement); null when Andy or the system asked. */
  runId: Id.nullable().default(null),
  /**
   * Refine's rating of what a wrong guess would cost (ADR-0075), kept so Autopilot can tell a
   * question it may answer under the Tolerance (AI-1015). Null: asked before it was kept, or not
   * by refine; Autopilot leaves those to Andy.
   */
  cost: GapCost.nullable().default(null),
  ...questionFormatFields,
});
export type Question = z.infer<typeof Question>;
