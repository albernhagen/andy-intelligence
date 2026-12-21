import { z } from "zod";
import { Id, Timestamp } from "./common";
import { BreakdownOverview, DraftedTicket, BREAKDOWN_LIMITS } from "./epic-breakdown";
import { DraftQuestion } from "./question-format";
import { DocsPullRequest, SectionId } from "./sections";
import { siblingDependencyIssues } from "./sibling-dependencies";

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * A plan change (AI-774, ADR-0311): the one proposal that turns Andy's pending section edits
 * (AI-740) into work. One direct model turn drafts it: milestones to add, change or drop, the
 * epics under them, the first epic's tickets and any questions. It is a level above the epic
 * breakdown (ADR-0155): the same drafted ticket, question and overview shapes, the same
 * propose, answer, approve and send back. One per project at a time, stored on the project.
 * All text is untrusted model output, so every field is capped (ADR-0028).
 */

export const PLAN_CHANGE_LIMITS = {
  milestones: 5,
  epicsPerMilestone: 8,
  /** The first epic's tickets; later epics' tickets are drafted when each comes up (auto-plan). */
  tickets: 15,
  name: 200,
  outcome: 300,
  summary: 2000,
  reason: 2000,
  questions: BREAKDOWN_LIMITS.questions,
  answer: 2000,
  /** One turn's output cap (the gateway's most). */
  maxOutputTokens: 16_000,
  /** Characters of open-ticket titles and milestone data one turn sends, at most. */
  context: 40_000,
  reply: 4_000,
} as const;

const capped = (max: number) => z.string().trim().min(1).max(max);

/** A new epic under a milestone the plan change adds or changes. */
export const PlanChangeEpic = z.strictObject({
  title: capped(BREAKDOWN_LIMITS.title),
  outcome: capped(PLAN_CHANGE_LIMITS.outcome),
});
export type PlanChangeEpic = z.infer<typeof PlanChangeEpic>;

/**
 * One milestone change. `add`: a new milestone with `name` and `outcome`. `change`: the existing
 * `milestoneId` takes the new name and outcome. `drop`: the existing one is parked. `epics` are
 * new epics created on it (never on a dropped one).
 */
export const PlanChangeMilestone = z
  .strictObject({
    action: z.enum(["add", "change", "drop"]),
    milestoneId: z.string().min(1).max(64).nullable(),
    name: capped(PLAN_CHANGE_LIMITS.name),
    outcome: capped(PLAN_CHANGE_LIMITS.outcome),
    epics: z.array(PlanChangeEpic).max(PLAN_CHANGE_LIMITS.epicsPerMilestone),
  })
  .superRefine((m, ctx) => {
    if (m.action === "add" && m.milestoneId !== null) {
      ctx.addIssue({ code: "custom", message: "an added milestone has no milestoneId" });
    }
    if (m.action !== "add" && m.milestoneId === null) {
      ctx.addIssue({ code: "custom", message: `a ${m.action} names its milestoneId` });
    }
    if (m.action === "drop" && m.epics.length > 0) {
      ctx.addIssue({ code: "custom", message: "a dropped milestone takes no new epics" });
    }
  });
export type PlanChangeMilestone = z.infer<typeof PlanChangeMilestone>;

/**
 * Where the first epic's tickets go: the first new epic in the proposal, or an existing epic by
 * key (a small edit: tickets and no milestone). Null: no tickets (an edit with nothing to build).
 */
export const PlanChangeTicketsFor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("new") }),
  z.strictObject({
    kind: z.literal("existing"),
    epicKey: z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/),
  }),
]);
export type PlanChangeTicketsFor = z.infer<typeof PlanChangeTicketsFor>;

export const PlanChangeProposal = z
  .strictObject({
    overview: BreakdownOverview,
    summary: capped(PLAN_CHANGE_LIMITS.summary),
    milestones: z.array(PlanChangeMilestone).max(PLAN_CHANGE_LIMITS.milestones),
    ticketsFor: PlanChangeTicketsFor.nullable(),
    tickets: z.array(DraftedTicket).max(PLAN_CHANGE_LIMITS.tickets),
    questions: z.array(DraftQuestion).max(PLAN_CHANGE_LIMITS.questions),
  })
  .superRefine((p, ctx) => {
    for (const message of siblingDependencyIssues(p.tickets)) {
      ctx.addIssue({ code: "custom", path: ["tickets"], message });
    }
    if (p.tickets.length > 0 && p.ticketsFor === null) {
      ctx.addIssue({ code: "custom", path: ["ticketsFor"], message: "tickets name their epic" });
    }
    if (p.ticketsFor?.kind === "new" && !p.milestones.some((m) => m.epics.length > 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["ticketsFor"],
        message: "tickets for a new epic need a new epic in milestones",
      });
    }
  });
export type PlanChangeProposal = z.infer<typeof PlanChangeProposal>;

/**
 * `drafting`: a model turn is running. `proposed`: waits for Andy. `approving`: approval is
 * creating records, resumable. `approved`: the receipt. `failed`: the last turn failed (`reason`
 * says why; Try again). `discarded`: dropped, edits kept.
 */
export const PlanChangeStatus = z.enum([
  "drafting",
  "proposed",
  "approving",
  "approved",
  "failed",
  "discarded",
]);
export type PlanChangeStatus = z.infer<typeof PlanChangeStatus>;

/** What approval created so far, in proposal order; resumable from here. */
export const PlanChangeCreated = z.object({
  pullRequest: DocsPullRequest.nullable(),
  /** One per `proposal.milestones` entry done: the milestone's id. */
  milestoneIds: z.array(z.string().max(64)).max(PLAN_CHANGE_LIMITS.milestones),
  /** Created epics' ids, in proposal order (milestone by milestone). */
  epicIds: z.array(Id).max(PLAN_CHANGE_LIMITS.milestones * PLAN_CHANGE_LIMITS.epicsPerMilestone),
  ticketIds: z.array(Id).max(PLAN_CHANGE_LIMITS.tickets),
  /** The tickets were sent on (Ready or Up next). */
  sentOn: z.boolean(),
});
export type PlanChangeCreated = z.infer<typeof PlanChangeCreated>;

export const PlanChange = z.object({
  status: PlanChangeStatus,
  /** Null while the first draft runs or when it failed. */
  proposal: PlanChangeProposal.nullable(),
  /** The pending edits it was drafted from. */
  sections: z.array(SectionId).max(SectionId.options.length),
  /** Andy's answers, by question index (as a string key). */
  answers: z.record(z.string().regex(/^\d{1,2}$/), z.string().trim().min(1).max(2000)),
  /** Andy's send-back note (the redraft reads it), or the failed turn's reason. */
  reason: z.string().max(PLAN_CHANGE_LIMITS.reason).nullable(),
  /**
   * The send-back note the last draft started from, kept when that draft fails so Try again
   * redrafts with it. Absent on plan changes stored before it.
   */
  note: z.string().max(PLAN_CHANGE_LIMITS.reason).nullish(),
  proposedBy: Actor,
  proposedAt: Timestamp,
  decidedBy: Actor.nullable(),
  decidedAt: Timestamp.nullable(),
  created: PlanChangeCreated.nullable(),
  /** Until when an approval holds it; another approval is refused until then. */
  approvalLeaseUntil: Timestamp.nullable(),
  /**
   * AI-896 (ADR-0300): when Andy's approval was queued to finish in the background; null once it
   * finishes or when it runs inline. Absent on plan changes stored before it.
   */
  approvalQueuedAt: Timestamp.nullish(),
  updatedAt: Timestamp,
});
export type PlanChange = z.infer<typeof PlanChange>;

/** Spread into `Project`: the project's plan change, if any (AI-774). Older projects: none. */
export const projectPlanChangeFields = {
  planChange: PlanChange.nullable().default(null),
};
export const projectPlanChangePatch = {
  planChange: PlanChange.nullable().optional(),
};

export const PlanChangeAnswers = z.object({
  /** Question index (0-based) to answer text; an empty string clears the answer. */
  answers: z.record(z.string().regex(/^\d{1,2}$/), z.string().max(PLAN_CHANGE_LIMITS.answer)),
});
export type PlanChangeAnswers = z.infer<typeof PlanChangeAnswers>;

export const PlanChangeDecision = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approved") }),
  z.object({
    decision: z.literal("rejected"),
    reason: z.string().trim().min(1).max(PLAN_CHANGE_LIMITS.reason),
  }),
]);
export type PlanChangeDecision = z.infer<typeof PlanChangeDecision>;

/** `GET …/plan-change`: the plan change (null: none) and whether a draft can start now. */
export const PlanChangeView = z.object({
  planChange: PlanChange.nullable(),
  /** Pending section edits not yet planned. */
  pendingEdits: z.number().int().min(0),
  /** Why Plan this change is off now, or null. */
  blocked: z.string().nullable(),
  /** Required questions with no answer yet: Approve stays off while any is open. */
  openRequired: z.number().int().min(0),
  /** A section changed since the draft: Approve is swapped for Redraft. */
  outOfDate: z.boolean(),
});
export type PlanChangeView = z.infer<typeof PlanChangeView>;

/** A plan change waiting for Andy, for the Needs-you inbox (one row per project). */
export const WaitingPlanChange = z.object({
  projectId: Id,
  projectKey: z.string(),
  status: PlanChangeStatus,
  summary: z.string(),
  openRequired: z.number().int().min(0),
});
export type WaitingPlanChange = z.infer<typeof WaitingPlanChange>;

/** The JSON Schema of `propose_plan_change`'s input, for the model (checked again with Zod). */
export function planChangeProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(PlanChangeProposal, { io: "input" });
  delete schema.$schema;
  return schema;
}

/** `POST …/plan-change/draft` body: Andy's send-back note, when redrafting. */
export const PlanChangeDraftRequest = z.object({
  note: z.string().trim().min(1).max(PLAN_CHANGE_LIMITS.reason).optional(),
});
export type PlanChangeDraftRequest = z.infer<typeof PlanChangeDraftRequest>;

/** What one draft did: the new waiting plan change, or why it stopped (edits kept). */
export const PlanChangeDraftResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    planChange: PlanChange,
    reply: z.string().max(PLAN_CHANGE_LIMITS.reply),
  }),
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type PlanChangeDraftResult = z.infer<typeof PlanChangeDraftResult>;
