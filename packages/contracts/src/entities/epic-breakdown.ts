import { z } from "zod";
import { Id, Size, Timestamp } from "./common";
import { ProjectPlanStatus } from "./project-plan";
import { QUESTION_FORMAT_LIMITS, questionLine } from "./question-format";
import { siblingDependencyIssues } from "./sibling-dependencies";

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * An epic breakdown (AI-383, ADR-0155): the plan-epic procedure's result for one top-level epic,
 * stored as a proposal until Andy decides it. Approved, each drafted ticket becomes a child of the
 * epic in Ideas, in order; nothing builds. `platform/procedures/plan-epic.schema.json` is the
 * agent's copy of EpicBreakdownProposal; this schema is the check. All text is untrusted agent
 * output, so every field is capped (ADR-0028).
 */

export const BREAKDOWN_LIMITS = {
  /** Tickets one proposal may hold (AI-472: was 12); an epic that needs more is split into more epics. */
  tickets: 30,
  summary: 4000,
  title: 200,
  body: 2000,
  criteria: 10,
  criterion: 500,
  sizeReason: 300,
  touches: 20,
  touch: 300,
  reason: 2000,
  /** Open decisions one draft may ask Andy (AI-481); each becomes a question on the epic. */
  questions: 10,
  question: 500,
  options: 5,
} as const;

const capped = (max: number) => z.string().trim().min(1).max(max);

/** The ticket types a breakdown may draft: never an epic. */
export const DraftedTicketType = z.enum(["feature", "chore", "bug", "spike"]);
export type DraftedTicketType = z.infer<typeof DraftedTicketType>;

/** One drafted child ticket. `blockedBy` holds 0-based indexes of sibling drafted tickets. */
export const DraftedTicket = z.strictObject({
  title: capped(BREAKDOWN_LIMITS.title),
  type: DraftedTicketType,
  size: Size,
  sizeReason: capped(BREAKDOWN_LIMITS.sizeReason),
  body: capped(BREAKDOWN_LIMITS.body),
  acceptanceCriteria: z
    .array(capped(BREAKDOWN_LIMITS.criterion))
    .min(1)
    .max(BREAKDOWN_LIMITS.criteria),
  touches: z.array(capped(BREAKDOWN_LIMITS.touch)).max(BREAKDOWN_LIMITS.touches),
  blockedBy: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(BREAKDOWN_LIMITS.tickets - 1),
    )
    .max(BREAKDOWN_LIMITS.tickets - 1),
});
export type DraftedTicket = z.infer<typeof DraftedTicket>;

/**
 * An open decision the drafter asks Andy (AI-481) instead of choosing silently: a decision with
 * options, each with its consequence, and the drafter's pick, which the draft already uses. Asked as
 * a question on the epic (Needs-you). `required`: the tickets can't be right without Andy's answer;
 * answering the last required one redrafts with every answer so far. An optional one keeps the
 * recommendation unless he answers it first.
 */
export const BreakdownQuestion = z
  .strictObject({
    question: questionLine(BREAKDOWN_LIMITS.question),
    required: z.boolean(),
    context: capped(QUESTION_FORMAT_LIMITS.context),
    options: z
      .array(
        z.strictObject({
          label: capped(QUESTION_FORMAT_LIMITS.label),
          consequence: capped(QUESTION_FORMAT_LIMITS.consequence),
        }),
      )
      .min(2)
      .max(BREAKDOWN_LIMITS.options),
    recommendation: z.strictObject({
      answer: capped(QUESTION_FORMAT_LIMITS.label),
      reason: capped(QUESTION_FORMAT_LIMITS.reason),
    }),
  })
  .refine((q) => q.options.some((o) => o.label === q.recommendation.answer), {
    path: ["recommendation", "answer"],
    message: "the recommended answer must equal one option's label",
  });
export type BreakdownQuestion = z.infer<typeof BreakdownQuestion>;

export const EpicBreakdownProposal = z
  .strictObject({
    summary: capped(BREAKDOWN_LIMITS.summary),
    tickets: z.array(DraftedTicket).min(1).max(BREAKDOWN_LIMITS.tickets),
    /** AI-481: open decisions for Andy; the draft uses each recommendation. Older drafts: none. */
    questions: z.array(BreakdownQuestion).max(BREAKDOWN_LIMITS.questions).default([]),
  })
  .superRefine((p, ctx) => {
    for (const message of siblingDependencyIssues(p.tickets)) {
      ctx.addIssue({ code: "custom", path: ["tickets"], message });
    }
  });
export type EpicBreakdownProposal = z.infer<typeof EpicBreakdownProposal>;

/** Same lifecycle as a project plan: `approving` while tickets are created, resumable. */
export const EpicBreakdownStatus = ProjectPlanStatus;
export type EpicBreakdownStatus = z.infer<typeof EpicBreakdownStatus>;

export const EpicBreakdown = z.object({
  projectId: Id,
  /** The top-level epic it breaks down; also its document id. */
  epicId: Id,
  status: EpicBreakdownStatus,
  proposal: EpicBreakdownProposal,
  proposedBy: Actor,
  proposedAt: Timestamp,
  decidedBy: Actor.nullable(),
  decidedAt: Timestamp.nullable(),
  /** Andy's note when he sent it back; the next drafting task reads it. */
  reason: z.string().max(BREAKDOWN_LIMITS.reason).nullable(),
  /** The tickets approval created, in proposal order. */
  ticketIds: z.array(Id).max(BREAKDOWN_LIMITS.tickets),
  /**
   * AI-481: the questions this draft asked on the epic, in `proposal.questions` order. A redraft
   * reads their answers; deciding the draft withdraws the open ones. The default keeps older ones.
   */
  questionIds: z.array(Id).max(BREAKDOWN_LIMITS.questions).default([]),
  /**
   * While an approval creates tickets: until when it holds the breakdown. Another approval (any
   * instance) is refused until then, so two can't create the same tickets; a crashed one's lease
   * runs out and approving again resumes. Null otherwise; the default keeps older documents.
   */
  approvalLeaseUntil: Timestamp.nullable().default(null),
  /**
   * AI-482: approval sends the tickets to Up next instead of Ideas; kept so a resumed approval
   * does the same. The default keeps older documents.
   */
  toUpNext: z.boolean().default(false),
  /** Optimistic concurrency stamp for the store. */
  updatedAt: Timestamp,
});
export type EpicBreakdown = z.infer<typeof EpicBreakdown>;

/** Andy's decision: approve, or send back with a note. */
export const EpicBreakdownDecision = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("approved"),
    /** AI-482: create the tickets in Up next (auto-refine takes them) instead of Ideas. */
    upNext: z.boolean().default(false),
  }),
  z.object({
    decision: z.literal("rejected"),
    reason: z.string().trim().min(1).max(BREAKDOWN_LIMITS.reason),
  }),
]);
export type EpicBreakdownDecision = z.infer<typeof EpicBreakdownDecision>;
/** What callers pass: `upNext` may be left out (Ideas). */
export type EpicBreakdownDecisionInput = z.input<typeof EpicBreakdownDecision>;

/** A breakdown waiting for Andy, with what the Needs-you inbox shows about its epic. */
export const WaitingEpicBreakdown = z.object({
  projectId: Id,
  projectKey: z.string(),
  epicId: Id,
  epicKey: z.string(),
  epicTitle: z.string(),
  breakdown: EpicBreakdown,
});
export type WaitingEpicBreakdown = z.infer<typeof WaitingEpicBreakdown>;
