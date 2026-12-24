import { z } from "zod";
import { StoredChat, ChatStatus } from "./stored-chat";
import { Id, Size, Timestamp, Urgency } from "./common";
import { GapConfidence, GapCost } from "./gap";
import { questionLine, recommendationIsAnOption, refineQuestionFields } from "./question-format";
import { RefineScores } from "./scores";
import { TouchesOutput } from "./touches";

/**
 * Refine chat (AI-436, ADR-0187): Andy refines one Up-next ticket in a conversation with Claude
 * on the ticket, a round in seconds instead of a queued refine task. Each turn is a paid Claude
 * API call through the chat gateway (ADR-0171). Claude reads the ticket, the brief, the
 * architecture overview and the repo's file list (no repo tools), replies in a few lines and
 * hands back the whole proposal through the `propose_refinement` tool: the ticket's fields and
 * the gaps it found, in a refine result's shape. The conversation and the proposal are stored on
 * the project as a draft, one refine chat per project at a time, and change nothing on the
 * ticket until Andy applies. Reply and proposal text are untrusted model output.
 */

export const REFINE_CHAT_LIMITS = {
  /** One message from Andy: what to look at, or his answers to a round's questions. */
  message: 4_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 12,
  /** Characters across the stored conversation; then he starts over. */
  chars: 60_000,
  /** Spend across one conversation, micro-USD ($3), below the daily cap. */
  maxMicroUsd: 3_000_000,
  /** One turn's output cap: a short reply and the whole proposal. */
  maxOutputTokens: 8_000,
  /** The brief's characters a turn sends; a longer one is cut there and Claude is told. */
  brief: 30_000,
  /** The architecture overview's characters a turn sends, cut the same way. */
  architecture: 30_000,
  /** Repo file paths a turn sends; a bigger repo's list is cut there and Claude is told. */
  files: 1_500,
  /** One path's characters; a longer path is left out. */
  path: 200,
  /** Folders a cut file list is summarised by (each with its file count). */
  folders: 300,
  summary: 2_000,
  body: 4_000,
  criteria: 20,
  criterion: 500,
  sizeReason: 300,
  scopeItems: 20,
  scopeItem: 300,
  /** Gaps one proposal may hold: fewer than a refine task's, since Andy answers in place. */
  gaps: 6,
  question: 500,
  assumption: 300,
  options: 5,
} as const;

const L = REFINE_CHAT_LIMITS;
const text = (max: number) => z.string().trim().min(1).max(max);

/** One thing Claude would have to guess: a refine result's gap (`RefineGap`), field for field. */
export const RefineChatGap = z
  .strictObject({
    question: questionLine(L.question),
    /** The default Claude would go with; recorded if the gap becomes an assumption. */
    assumption: text(L.assumption),
    ...refineQuestionFields(L.options),
    cost: GapCost,
    confidence: GapConfidence,
    urgency: Urgency.default("normal"),
  })
  .superRefine(recommendationIsAnOption);
export type RefineChatGap = z.infer<typeof RefineChatGap>;

/** `propose_refinement`'s input: the whole proposal, every round. An epic is never chat-refined. */
export const RefineChatProposal = z.strictObject({
  summary: text(L.summary),
  type: z.enum(["feature", "chore", "bug", "spike"]),
  size: Size,
  sizeReason: text(L.sizeReason),
  ...RefineScores,
  outOfScope: z.array(text(L.scopeItem)).max(L.scopeItems),
  touches: TouchesOutput,
  /** The ticket's body, rewritten; null: keep the ticket's own. */
  body: text(L.body).nullable(),
  acceptanceCriteria: z.array(text(L.criterion)).min(1).max(L.criteria),
  /**
   * ADR-0270: the criteria, word for word, a post-deploy check can see on the live app without
   * signing in; empty when none can. Null (older drafts): not judged, so applying leaves the mark.
   */
  postDeployCriteria: z.array(text(L.criterion)).max(L.criteria).nullable().default(null),
  /** What is still a guess; empty when Andy has settled everything. */
  gaps: z.array(RefineChatGap).max(L.gaps),
});
export type RefineChatProposal = z.infer<typeof RefineChatProposal>;

/** The proposal as stored. */
export const RefineChatDraft = z.object({
  proposal: RefineChatProposal,
  /** The chat run that handed it back. */
  runId: z.string().min(1),
  draftedAt: Timestamp,
  /**
   * The ticket's `updatedAt` as the turn read it. An apply is refused once the ticket has changed
   * since, so a stale proposal never overwrites a newer edit. Null: not recorded, not checked.
   */
  ticketUpdatedAt: Timestamp.nullable().default(null),
});
export type RefineChatDraft = z.infer<typeof RefineChatDraft>;

/** The project's one refine chat: which ticket, the conversation (`StoredChat`), the draft. */
export const RefineChat = z.object({
  ticketId: Id,
  chat: StoredChat,
  draft: RefineChatDraft.nullable().default(null),
});
export type RefineChat = z.infer<typeof RefineChat>;

/** `POST …/tickets/:id/refine-chat`: one message from Andy. */
export const RefineChatTurnRequest = z.strictObject({
  message: text(L.message),
});
export type RefineChatTurnRequest = z.infer<typeof RefineChatTurnRequest>;

/** `GET …/tickets/:id/refine-chat`: this ticket's refine chat and whether it can run. */
export const RefineChatView = z.object({
  status: ChatStatus,
  /** Why this ticket can't be refined in chat now (not in Up next, an epic, open questions); else null. */
  problem: z.string().nullable(),
  /** This ticket's conversation; null: none yet. */
  chat: StoredChat.nullable(),
  draft: RefineChatDraft.nullable(),
  /** Another ticket's refine chat is under way in this project (one at a time); else null. */
  busyWith: z.object({ ticketId: Id, key: z.string(), title: z.string() }).nullable(),
});
export type RefineChatView = z.infer<typeof RefineChatView>;

/** A finished turn: the reply, the stored conversation and the proposal it left. */
export const RefineChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: StoredChat,
    draft: RefineChatDraft.nullable(),
    /** Why the proposal didn't change this turn (it failed its check); null otherwise. */
    draftProblem: z.string().nullable(),
  }),
  /** Chat is off (provider switch or no key): offer the refine task. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type RefineChatTurnResult = z.infer<typeof RefineChatTurnResult>;

/** One server-sent event of a streamed turn: text as it comes, then the result. */
export const RefineChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), result: RefineChatTurnResult }),
  /** Refused after the stream opened (e.g. another turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type RefineChatStreamEvent = z.infer<typeof RefineChatStreamEvent>;

/** `POST …/tickets/:id/refine-chat/apply`: what applying the proposal did to the ticket. */
export const RefineChatApplyResult = z.object({
  /** Gaps asked as questions on the ticket (they wait in Needs you). */
  asked: z.number().int().min(0),
  /** Gaps recorded as assumptions. */
  assumed: z.number().int().min(0),
  /** The ticket's stage after the apply: `ready` when nothing is open and it meets its Definition of Ready. */
  stage: z.string(),
  /** What else Andy should know (a cap turned a question into an assumption, a missing field); null: nothing. */
  notice: z.string().nullable(),
});
export type RefineChatApplyResult = z.infer<typeof RefineChatApplyResult>;

/** Spread into `Project`: null until Andy's first message, and again once he applies or starts over. */
export const projectRefineChatFields = {
  refineChat: RefineChat.nullable().default(null),
};
/**
 * Spread into `ProjectPatch` (storage only; set by the domain).
 * @public Used by other contracts modules through `exports.gen.ts`, which knip doesn't follow.
 */
export const projectRefineChatPatch = {
  refineChat: RefineChat.nullable().optional(),
};

/** The JSON Schema of `propose_refinement`'s input, for the model (checked again with the Zod schema). */
export function refineChatProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(RefineChatProposal, { io: "input" });
  delete schema.$schema;
  return schema;
}
