import { z } from "zod";
import { BRIEF_DRAFT_LIMITS, BriefDraft, BriefDraftAnswers, BriefDraftOutput } from "./brief-draft";
import { Timestamp } from "./common";

/**
 * Brief chat (AI-421, ADR-0172): Andy drafts the brief in a conversation with Claude on the brief
 * step, a round in seconds instead of a queued draft-brief task. Each turn is a paid Claude API
 * call through the chat gateway (ADR-0171). Claude replies in a few lines and hands back the whole
 * draft through the `propose_draft` tool; the draft lands in the project's `briefDraft`, where
 * "Use this draft" and the brief's PR read it as before. The conversation is stored on the
 * project, capped. Reply and draft text are untrusted model output.
 */

export const BRIEF_CHAT_LIMITS = {
  /** One message from Andy: the first is usually his notes, so the notes' cap. */
  message: BRIEF_DRAFT_LIMITS.notes,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 200_000,
  /** Spend across one conversation, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap: a short reply and the whole draft. */
  maxOutputTokens: 12_000,
  /** Pages one turn may fetch. */
  maxFetches: 5,
  /** Pages one turn records. */
  fetchedPerTurn: 10,
  url: 2_000,
} as const;

const L = BRIEF_CHAT_LIMITS;

export const BriefChatFetch = z.object({
  url: z.string().max(L.url),
  ok: z.boolean(),
});
export type BriefChatFetch = z.infer<typeof BriefChatFetch>;

export const BriefChatMessage = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(L.message),
  at: Timestamp,
  /** The chat run that answered (assistant messages); null for Andy's. */
  runId: z.string().min(1).nullable().default(null),
  /** Pages Claude fetched while answering. */
  fetched: z.array(BriefChatFetch).max(L.fetchedPerTurn).default([]),
});
export type BriefChatMessage = z.infer<typeof BriefChatMessage>;

export const BriefChat = z.object({
  /** Andy's and Claude's messages in order, a reply after each of his. */
  messages: z.array(BriefChatMessage).max(L.rounds * 2),
  /** What this conversation's turns cost, micro-USD (settled, or a turn's worst case). */
  spentMicroUsd: z.number().int().nonnegative(),
  startedAt: Timestamp,
  updatedAt: Timestamp,
  /**
   * A new random value on every write. A turn writes its result only while the stored value is
   * the one it started from, so a turn that ends after a start-over or a proposed brief is dropped.
   */
  rev: z.string().max(64).default(""),
});
export type BriefChat = z.infer<typeof BriefChat>;

/** `POST …/brief/chat`: one message from Andy. */
export const BriefChatTurnRequest = z.strictObject({
  message: z.string().trim().min(1).max(L.message),
});
export type BriefChatTurnRequest = z.infer<typeof BriefChatTurnRequest>;

/**
 * `propose_draft`'s input: the draft-brief output without `sources` (the chat records its own
 * fetches), and `research` only when it changed, so a round stays short.
 */
export const BriefChatDraftInput = z.strictObject({
  answers: BriefDraftAnswers,
  questions: BriefDraftOutput.shape.questions,
  research: BriefDraftOutput.shape.research.optional(),
});
export type BriefChatDraftInput = z.infer<typeof BriefChatDraftInput>;

/** Whether chat can run for the project now, or why not. */
export const BriefChatStatus = z.discriminatedUnion("on", [
  z.object({ on: z.literal(true) }),
  z.object({ on: z.literal(false), reason: z.string() }),
]);
export type BriefChatStatus = z.infer<typeof BriefChatStatus>;

/** `GET …/brief/chat`: the conversation, whether chat is on, and the latest draft. */
export const BriefChatView = z.object({
  status: BriefChatStatus,
  chat: BriefChat.nullable(),
  draft: BriefDraft.nullable(),
});
export type BriefChatView = z.infer<typeof BriefChatView>;

/** A finished turn: the reply, the stored conversation and the draft it left. */
export const BriefChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: BriefChat,
    draft: BriefDraft.nullable(),
    /** Why the draft didn't change this turn (no draft handed back, or it failed its check). */
    draftProblem: z.string().nullable(),
  }),
  /** Chat is off (provider switch or no key): offer the agent draft. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type BriefChatTurnResult = z.infer<typeof BriefChatTurnResult>;

/** One server-sent event of a streamed turn: text and fetches as they come, then the result. */
export const BriefChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("fetch"), url: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal("result"), result: BriefChatTurnResult }),
  /** Refused after the stream opened (e.g. another turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type BriefChatStreamEvent = z.infer<typeof BriefChatStreamEvent>;

/** Spread into `Project`: null until Andy sends his first message. */
export const projectBriefChatFields = {
  briefChat: BriefChat.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectBriefChatPatch = {
  briefChat: BriefChat.nullable().optional(),
};

/** The JSON Schema of `propose_draft`'s input, for the model (checked again with the Zod schema). */
export function briefChatDraftJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(BriefChatDraftInput, { io: "input" });
  delete schema.$schema;
  return schema;
}
