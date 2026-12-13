import { z } from "zod";
import { Id, Timestamp } from "./common";
import { MilestoneCase } from "./milestone";
import {
  DRAFT_QUESTION_LIMITS,
  DraftAnswer,
  DraftQuestion,
  SETTLED_ANSWERS_MAX,
  SettledAnswer,
} from "./question-format";

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * A project plan (AI-108, AI-65: Project planning baked into the flow): the plan-project
 * procedure's result, stored on the project as a proposal until Andy decides it. Approved, each
 * milestone becomes an epic, in order (ADR-0060). `platform/procedures/plan-project.schema.json`
 * is the agent's copy of ProjectPlanProposal; this schema is the check. All text is untrusted.
 */

export const PLAN_LIMITS = {
  summary: 4000,
  milestones: 10,
  title: 60,
  goal: 300,
  doneWhen: 5,
  slices: 10,
  item: 200,
  reason: 2000,
} as const;

const Line = z.string().trim().min(1).max(PLAN_LIMITS.item);

export const PlannedMilestone = z.object({
  title: z.string().trim().min(1).max(PLAN_LIMITS.title),
  goal: z.string().trim().min(1).max(PLAN_LIMITS.goal),
  doneWhen: z.array(Line).min(1).max(PLAN_LIMITS.doneWhen),
  slices: z.array(Line).min(1).max(PLAN_LIMITS.slices),
  /**
   * Why it is worth building (ADR-0149): the agent schema requires it; optional here so plans
   * stored before it still parse. Approval stores it on the milestone it creates.
   */
  case: MilestoneCase.optional(),
  /**
   * AI-748: an existing milestone of the project this item adopts. Approval attaches to it (and
   * approves it, storing this case if it has none) instead of creating an epic and a milestone,
   * so a project that already has milestones can get a plan without duplicates. Set by an owner's
   * submission; the plan-project agent and the plan chat don't see milestone ids (not in the
   * agent schema), and a redraft keeps it on an item whose title is unchanged.
   */
  milestoneId: Id.optional(),
});
export type PlannedMilestone = z.infer<typeof PlannedMilestone>;

export const ProjectPlanProposal = z.strictObject({
  summary: z.string().trim().min(1).max(PLAN_LIMITS.summary),
  milestones: z.array(PlannedMilestone).min(1).max(PLAN_LIMITS.milestones),
  /**
   * AI-486 (ADR-0191): open decisions for Andy, each required or optional; the plan already uses
   * each recommendation. Plans stored before it: none.
   */
  questions: z.array(DraftQuestion).max(DRAFT_QUESTION_LIMITS.questions).default([]),
});
export type ProjectPlanProposal = z.infer<typeof ProjectPlanProposal>;

/** `approving`: epics are being created; approving again resumes from the next milestone. */
export const ProjectPlanStatus = z.enum(["proposed", "approving", "approved", "rejected"]);
export type ProjectPlanStatus = z.infer<typeof ProjectPlanStatus>;

export const ProjectPlan = z.object({
  status: ProjectPlanStatus,
  proposal: ProjectPlanProposal,
  proposedBy: Actor,
  proposedAt: Timestamp,
  decidedBy: Actor.nullable(),
  decidedAt: Timestamp.nullable(),
  /** Andy's reason for a rejection. */
  reason: z.string().max(PLAN_LIMITS.reason).nullable(),
  /** The epics approval created, in milestone order (adopted milestones create none). */
  epicIds: z.array(Id).max(PLAN_LIMITS.milestones),
  /**
   * AI-748: the number the first new milestone takes (`M<N>: <title>`), fixed when approval
   * starts: one past the project's highest `M<N>` then, so new milestones never reuse an existing
   * number. Absent (plans approved before it, or not yet approving): 1.
   */
  numberFrom: z.number().int().min(0).max(1000).optional(),
  /**
   * AI-486: Andy's answers to `proposal.questions`, by index, one per question at most. Answering
   * the last required one redrafts the plan with them. The default keeps older plans.
   */
  answers: z.array(DraftAnswer).max(DRAFT_QUESTION_LIMITS.questions).default([]),
  /** AI-559: answers from earlier drafts, which every redraft's prompt carries. */
  settled: z.array(SettledAnswer).max(SETTLED_ANSWERS_MAX).default([]),
});
export type ProjectPlan = z.infer<typeof ProjectPlan>;

/** Andy's decision on a proposed plan; a rejection needs a reason. */
export const ProjectPlanDecision = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approved") }),
  z.object({
    decision: z.literal("rejected"),
    reason: z.string().trim().min(1).max(PLAN_LIMITS.reason),
  }),
]);
export type ProjectPlanDecision = z.infer<typeof ProjectPlanDecision>;

/** Spread into `Project`: null until a plan is proposed. */
export const projectPlanFields = {
  projectPlan: ProjectPlan.nullable().default(null),
};

/** Spread into `ProjectPatch` (storage only; never in ProjectSettings, so no caller sets it). */
export const projectPlanPatch = {
  projectPlan: ProjectPlan.nullable().optional(),
};
