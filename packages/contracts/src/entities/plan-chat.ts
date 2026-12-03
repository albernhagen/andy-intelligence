import { z } from "zod";
import { BriefChat, BriefChatStatus } from "./brief-chat";
import { MilestoneCase } from "./milestone";
import { PLAN_LIMITS, PlannedMilestone, ProjectPlan } from "./project-plan";
import { DRAFT_QUESTION_LIMITS, DraftQuestion } from "./question-format";

/**
 * Plan chat (AI-432, ADR-0179): Andy plans a new project's milestones in a conversation with
 * Claude on the plan step, a round in seconds instead of a queued plan-project task. Each turn is
 * a paid Claude API call through the chat gateway (ADR-0171). Claude reads the brief from the
 * default branch, replies in a few lines and hands back the whole plan through the `propose_plan`
 * tool; the plan is stored as the project's proposal, which Andy approves or parks as before. The
 * conversation is stored on the project, capped. Reply and plan text are untrusted model output.
 */

export const PLAN_CHAT_LIMITS = {
  /** One message from Andy: what to change, or what to keep in mind. */
  message: 8_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 100_000,
  /** Spend across one conversation, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap: a short reply and the whole plan. */
  maxOutputTokens: 8_000,
  /** The brief's characters a turn sends; a longer brief is cut there and Claude is told. */
  brief: 60_000,
} as const;

const L = PLAN_CHAT_LIMITS;

/** The stored conversation: the brief chat's shape (messages, spend, `rev`); nothing is fetched. */
export const PlanChat = BriefChat;
export type PlanChat = z.infer<typeof PlanChat>;

/** `POST …/plan/chat`: one message from Andy; none on the first round means "plan from the brief". */
export const PlanChatTurnRequest = z.strictObject({
  message: z.string().trim().max(L.message).default(""),
});
export type PlanChatTurnRequest = z.infer<typeof PlanChatTurnRequest>;

/** `propose_plan`'s input: a plan proposal whose every milestone has its case (ADR-0149). */
export const PlanChatProposalInput = z.strictObject({
  summary: z.string().trim().min(1).max(PLAN_LIMITS.summary),
  milestones: z
    .array(PlannedMilestone.extend({ case: MilestoneCase }))
    .min(1)
    .max(PLAN_LIMITS.milestones),
  /** AI-486: open decisions for Andy (required or optional); the plan uses each recommendation. */
  questions: z.array(DraftQuestion).max(DRAFT_QUESTION_LIMITS.questions).default([]),
});
export type PlanChatProposalInput = z.infer<typeof PlanChatProposalInput>;

/** `GET …/plan/chat`: the conversation, whether chat is on, and the project's plan. */
export const PlanChatView = z.object({
  status: BriefChatStatus,
  chat: PlanChat.nullable(),
  plan: ProjectPlan.nullable(),
});
export type PlanChatView = z.infer<typeof PlanChatView>;

/** A finished turn: the reply, the stored conversation and the plan it left. */
export const PlanChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: PlanChat,
    plan: ProjectPlan.nullable(),
    /** Why the plan didn't change this turn (none handed back, or it failed its check). */
    planProblem: z.string().nullable(),
  }),
  /** Chat is off (provider switch or no key): offer the plan-project task. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type PlanChatTurnResult = z.infer<typeof PlanChatTurnResult>;

/** One server-sent event of a streamed turn: text as it comes, then the result. */
export const PlanChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), result: PlanChatTurnResult }),
  /** Refused after the stream opened (e.g. another turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type PlanChatStreamEvent = z.infer<typeof PlanChatStreamEvent>;

/** Spread into `Project`: null until Andy's first round. */
export const projectPlanChatFields = {
  planChat: PlanChat.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectPlanChatPatch = {
  planChat: PlanChat.nullable().optional(),
};

/** The JSON Schema of `propose_plan`'s input, for the model (checked again with the Zod schema). */
export function planChatProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(PlanChatProposalInput, { io: "input" });
  delete schema.$schema;
  return schema;
}
