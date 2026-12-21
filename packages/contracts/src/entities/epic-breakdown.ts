import { z } from "zod";
import { Id, Size, Timestamp } from "./common";
import { ChatStatus } from "./stored-chat";
import { DRAFT_QUESTION_LIMITS, DraftQuestion } from "./question-format";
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
  /** AI-638: further epics one draft may propose (a split), each created on approval if kept. */
  split: 5,
  /** An epic's outcome cap: the ticket's own (`EPIC_OUTCOME_MAX`, in ./index). */
  outcome: 300,
  /** AI-636: each line of the overview (what, why, how): two or three sentences. */
  overviewLine: 600,
  /** Open decisions one draft may ask Andy (AI-481); each becomes a question on the epic. */
  questions: DRAFT_QUESTION_LIMITS.questions,
  question: DRAFT_QUESTION_LIMITS.question,
  options: DRAFT_QUESTION_LIMITS.options,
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
 * An open decision the drafter asks Andy (AI-481), asked as a question on the epic (Needs-you).
 * The shared draft question format (`DraftQuestion`, AI-486).
 */
export const BreakdownQuestion = DraftQuestion;
export type BreakdownQuestion = DraftQuestion;

/**
 * AI-636: the epic at a glance, read before any ticket: what it delivers, why it matters (who
 * gains, what it unblocks) and how the tickets get there (approach and build order). Older drafts
 * have none; the web falls back to the epic's outcome and `summary`.
 */
export const BreakdownOverview = z.strictObject({
  what: capped(BREAKDOWN_LIMITS.overviewLine),
  why: capped(BREAKDOWN_LIMITS.overviewLine),
  how: capped(BREAKDOWN_LIMITS.overviewLine),
});
export type BreakdownOverview = z.infer<typeof BreakdownOverview>;

/**
 * AI-638: a further epic the draft proposes when the epic needs more than one proposal's tickets
 * or holds more than one outcome a user sees separately. The draft covers the first outcome; on
 * approval each split epic Andy keeps is created under the same milestone, with no tickets yet
 * (auto-plan or Andy drafts its breakdown next).
 */
export const SplitEpic = z.strictObject({
  title: capped(BREAKDOWN_LIMITS.title),
  outcome: capped(BREAKDOWN_LIMITS.outcome),
});
export type SplitEpic = z.infer<typeof SplitEpic>;

export const EpicBreakdownProposal = z
  .strictObject({
    overview: BreakdownOverview.optional(),
    summary: capped(BREAKDOWN_LIMITS.summary),
    tickets: z.array(DraftedTicket).min(1).max(BREAKDOWN_LIMITS.tickets),
    /** AI-481: open decisions for Andy; the draft uses each recommendation. Older drafts: none. */
    questions: z.array(BreakdownQuestion).max(BREAKDOWN_LIMITS.questions).default([]),
    /** AI-638: further epics this draft proposes (a split). Absent or empty: none. */
    split: z.array(SplitEpic).max(BREAKDOWN_LIMITS.split).optional(),
  })
  .superRefine((p, ctx) => {
    for (const message of siblingDependencyIssues(p.tickets)) {
      ctx.addIssue({ code: "custom", path: ["tickets"], message });
    }
  });
export type EpicBreakdownProposal = z.infer<typeof EpicBreakdownProposal>;

/** `approving` while tickets are created, resumable (the removed project plan had the same, AI-961). */
export const EpicBreakdownStatus = z.enum(["proposed", "approving", "approved", "rejected"]);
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
   * AI-894 (ADR-0300): when Andy's approval was queued to finish in the background; null once it
   * ends, or when it ran inline. The default keeps older documents.
   */
  approvalQueuedAt: Timestamp.nullable().default(null),
  /**
   * AI-482: approval sends the tickets to Up next instead of Ideas; kept so a resumed approval
   * does the same. The default keeps older documents.
   */
  toUpNext: z.boolean().default(false),
  /**
   * AI-638: the `proposal.split` indexes Andy kept on approval, kept so a resumed approval creates
   * the same epics; null before approval. The default keeps older documents.
   */
  splitKept: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(BREAKDOWN_LIMITS.split - 1),
    )
    .max(BREAKDOWN_LIMITS.split)
    .nullable()
    .default(null),
  /** AI-638: the split epics approval created (or found already there), in `splitKept` order. */
  splitEpicIds: z.array(Id).max(BREAKDOWN_LIMITS.split).default([]),
  /** Optimistic concurrency stamp for the store. */
  updatedAt: Timestamp,
});
export type EpicBreakdown = z.infer<typeof EpicBreakdown>;

/** Andy's decision: approve, or send back with a note. */
export const EpicBreakdownDecision = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("approved"),
    /**
     * AI-482, AI-639: true sends the tickets on (Ready when they meet the Definition of Ready,
     * else Up next); false keeps them in Ideas. Left out: the draft's stored choice
     * (`toUpNext`, true for new drafts), so a resumed approval never overrides Andy's choice.
     */
    upNext: z.boolean().optional(),
    /**
     * AI-638: the `proposal.split` indexes (0-based) to create as epics; the rest are dismissed.
     * Left out: every proposed one.
     */
    split: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .max(BREAKDOWN_LIMITS.split - 1),
      )
      .max(BREAKDOWN_LIMITS.split)
      .optional(),
  }),
  z.object({
    decision: z.literal("rejected"),
    reason: z.string().trim().min(1).max(BREAKDOWN_LIMITS.reason),
  }),
]);
export type EpicBreakdownDecision = z.infer<typeof EpicBreakdownDecision>;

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

/**
 * Direct drafting (AI-527, ADR-0205): when chat is on, Draft, Redraft and Send back run one Claude
 * turn through the chat gateway (`epic-chat`) instead of a plan-epic agent task, and the draft
 * lands in place in seconds. Nothing is fetched and the repo isn't read: the control plane sends
 * the epic, its milestone, its existing children, the merged brief and the last draft.
 */
export const EPIC_CHAT_LIMITS = {
  /** One turn's output cap: a short reply and a whole draft (the gateway's most). */
  maxOutputTokens: 16_000,
  /** The brief's characters a turn sends; a longer brief is cut there and Claude is told. */
  brief: 40_000,
  /** One reply's characters kept in the result. */
  reply: 4_000,
} as const;

/** Whether drafting runs directly now, or why not (the stored chat status shape). */
export const EpicDraftStatus = ChatStatus;
export type EpicDraftStatus = z.infer<typeof EpicDraftStatus>;

/** `GET …/breakdown`: the epic's breakdown and whether drafting runs directly. */
export const EpicBreakdownView = z.object({
  breakdown: EpicBreakdown.nullable(),
  direct: EpicDraftStatus,
});
export type EpicBreakdownView = z.infer<typeof EpicBreakdownView>;

/** What one draft request did. */
export const EpicDraftResult = z.discriminatedUnion("kind", [
  /** Drafted directly: the new waiting draft. */
  z.object({
    kind: z.literal("done"),
    breakdown: EpicBreakdown,
    reply: z.string().max(EPIC_CHAT_LIMITS.reply),
  }),
  /** Chat is off: a plan-epic agent task started instead (`reason`: why not direct). */
  z.object({ kind: z.literal("task"), runId: Id, reason: z.string() }),
  /** The turn failed or its draft failed the check; nothing was stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type EpicDraftResult = z.infer<typeof EpicDraftResult>;

/** One server-sent event of a streamed draft: reply text as it comes, then the result. */
export const EpicDraftStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), result: EpicDraftResult }),
  /** Refused after the stream opened (e.g. another chat turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type EpicDraftStreamEvent = z.infer<typeof EpicDraftStreamEvent>;

/** The JSON Schema of `propose_tickets`' input, for the model (checked again with the Zod schema). */
export function epicBreakdownProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(EpicBreakdownProposal, { io: "input" });
  delete schema.$schema;
  // AI-636: a new draft must lead with its overview; only stored (older) drafts may lack one.
  const required = (schema.required as string[] | undefined) ?? [];
  schema.required = ["overview", ...required.filter((k) => k !== "overview")];
  return schema;
}
