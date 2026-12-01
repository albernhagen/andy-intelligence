import { z } from "zod";
import { BriefChat, BriefChatStatus } from "./brief-chat";
import { Timestamp } from "./common";
import { IDEATE_LIMITS, IdeateEpic, IdeateSpec } from "./ideate";

/**
 * Ideate chat (AI-433, ADR-0180): Andy shapes an idea into an epic in a conversation with Claude
 * on the board, a round in seconds instead of a queued ideate task. Each turn is a paid Claude
 * API call through the chat gateway (ADR-0171). Claude reads the brief from the default branch,
 * replies in a few lines and hands back the whole proposal (the epic and its spec draft) through
 * the `propose_epic` tool. The proposal is stored on the project as a draft and creates nothing:
 * the epic and the spec PR are made only when Andy records it, as a submitted ideate result is.
 * Reply and proposal text are untrusted model output.
 */

export const IDEATE_CHAT_LIMITS = {
  /** One message from Andy; the first is the idea, so the idea's cap. */
  message: IDEATE_LIMITS.idea,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 100_000,
  /** Spend across one conversation, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap: a short reply, the epic and the spec. */
  maxOutputTokens: 8_000,
  /** The brief's characters a turn sends; a longer brief is cut there and Claude is told. */
  brief: 60_000,
} as const;

const L = IDEATE_CHAT_LIMITS;

/** The stored conversation: the brief chat's shape (messages, spend, `rev`); nothing is fetched. */
export const IdeateChat = BriefChat;
export type IdeateChat = z.infer<typeof IdeateChat>;

/** `POST …/ideate/chat`: one message from Andy; the first is the idea. */
export const IdeateChatTurnRequest = z.strictObject({
  message: z.string().trim().min(1).max(L.message),
});
export type IdeateChatTurnRequest = z.infer<typeof IdeateChatTurnRequest>;

/** `propose_epic`'s input: an ideate result's epic outcome, without the question fields. */
export const IdeateChatProposal = z.strictObject({
  summary: z.string().trim().min(1).max(IDEATE_LIMITS.summary),
  epic: IdeateEpic,
  spec: IdeateSpec,
});
export type IdeateChatProposal = z.infer<typeof IdeateChatProposal>;

/** The proposal as stored: what recording will create, and the idea it came from. */
export const IdeateChatDraft = z.object({
  /** Andy's first message of the conversation. */
  idea: z.string().min(1).max(IDEATE_LIMITS.idea),
  proposal: IdeateChatProposal,
  /** The chat run that handed it back. */
  runId: z.string().min(1),
  draftedAt: Timestamp,
});
export type IdeateChatDraft = z.infer<typeof IdeateChatDraft>;

/** `GET …/ideate/chat`: the conversation, whether chat is on, and the proposal to record. */
export const IdeateChatView = z.object({
  status: BriefChatStatus,
  chat: IdeateChat.nullable(),
  draft: IdeateChatDraft.nullable(),
});
export type IdeateChatView = z.infer<typeof IdeateChatView>;

/** A finished turn: the reply, the stored conversation and the proposal it left. */
export const IdeateChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: IdeateChat,
    draft: IdeateChatDraft.nullable(),
    /** Why the proposal didn't change this turn (it failed its check); null otherwise. */
    draftProblem: z.string().nullable(),
  }),
  /** Chat is off (provider switch or no key): offer the ideate task. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type IdeateChatTurnResult = z.infer<typeof IdeateChatTurnResult>;

/** One server-sent event of a streamed turn: text as it comes, then the result. */
export const IdeateChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), result: IdeateChatTurnResult }),
  /** Refused after the stream opened (e.g. another turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type IdeateChatStreamEvent = z.infer<typeof IdeateChatStreamEvent>;

/** Spread into `Project`: null until Andy's first message, and again once he records or starts over. */
export const projectIdeateChatFields = {
  ideateChat: IdeateChat.nullable().default(null),
  ideateDraft: IdeateChatDraft.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectIdeateChatPatch = {
  ideateChat: IdeateChat.nullable().optional(),
  ideateDraft: IdeateChatDraft.nullable().optional(),
};

/** The JSON Schema of `propose_epic`'s input, for the model (checked again with the Zod schema). */
export function ideateChatProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(IdeateChatProposal, { io: "input" });
  delete schema.$schema;
  return schema;
}
