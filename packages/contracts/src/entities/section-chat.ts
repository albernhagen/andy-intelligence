import { z } from "zod";
import { BriefChat, BriefChatStatus } from "./brief-chat";
import { Timestamp } from "./common";
import { SECTION_EDIT_MAX_CHARS, SectionChangeSource, SectionId } from "./sections";

/**
 * Ask for changes (AI-742, ADR-0318): the one chat box, in the bar of the Product and
 * Architecture pages. Andy types an ask; one Claude turn through the chat gateway (step `chat`,
 * the model from routing) replies and proposes new text for named sections through the
 * `propose_edits` tool. Each proposal is stored at once as an edit (a pending section change,
 * source `chat`), so the page shows it in place; Keep, Change it and Discard settle it. The chat
 * never writes the repo or tickets itself. Reply and proposed text are untrusted model output.
 */

export const SECTION_CHAT_LIMITS = {
  /** One ask from Andy. */
  message: 8_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's asks in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 200_000,
  /** Spend across one conversation, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap: a short reply and up to `edits` whole sections. */
  maxOutputTokens: 16_000,
  /** Sections one turn may propose. */
  edits: 6,
  /** Proposals kept on the conversation; the oldest go first. */
  proposals: 40,
  /** One section's text as the model sees it; a longer section can't be edited by chat. */
  sectionPromptChars: 8_000,
  /** No fetching: the chat reads only the two pages. */
  maxFetches: 0,
  fetchedPerTurn: 10,
  url: 2_000,
} as const;

const L = SECTION_CHAT_LIMITS;

/** `propose_edits`' input: each section's whole new markdown, without its heading. */
export const SectionChatEditsInput = z.strictObject({
  edits: z
    .array(
      z.strictObject({
        sectionId: SectionId,
        markdown: z.string().max(SECTION_EDIT_MAX_CHARS),
      }),
    )
    .max(L.edits),
});
export type SectionChatEditsInput = z.infer<typeof SectionChatEditsInput>;

/**
 * One section the chat proposed. `proposed`: stored as the section's edit, waiting for Keep or
 * Discard; `kept`: Andy kept it; `discarded`: Andy discarded it (the earlier edit, if any, is
 * back); `failed`: it could not be stored, `problem` says why.
 */
export const SectionChatProposal = z.object({
  id: z.string().min(1).max(64),
  sectionId: SectionId,
  markdown: z.string().max(SECTION_EDIT_MAX_CHARS),
  /** The section's edit this replaced (restored on Discard); null when there was none. */
  replaced: z.string().max(SECTION_EDIT_MAX_CHARS).nullable(),
  /** Who wrote the replaced edit, so Discard restores it with its own source; absent on old rows. */
  replacedSource: SectionChangeSource.nullable().optional(),
  status: z.enum(["proposed", "kept", "discarded", "failed"]),
  problem: z.string().max(500).nullable(),
  runId: z.string().min(1),
  at: Timestamp,
});
export type SectionChatProposal = z.infer<typeof SectionChatProposal>;

/** `POST …/ask`: one ask from Andy. */
export const SectionChatTurnRequest = z.strictObject({
  message: z.string().trim().min(1).max(L.message),
});
export type SectionChatTurnRequest = z.infer<typeof SectionChatTurnRequest>;

/** `POST …/ask/proposals/{proposalId}`: Keep or Discard one proposal. */
export const SectionChatProposalAction = z.strictObject({
  action: z.enum(["keep", "discard"]),
});
export type SectionChatProposalAction = z.infer<typeof SectionChatProposalAction>;

/** `GET …/ask`: the conversation, its proposals and whether chat is on (and why not). */
export const SectionChatView = z.object({
  status: BriefChatStatus,
  chat: BriefChat.nullable(),
  proposals: z.array(SectionChatProposal),
});
export type SectionChatView = z.infer<typeof SectionChatView>;

/** A finished turn: the reply, the stored conversation and every proposal. */
export const SectionChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: BriefChat,
    proposals: z.array(SectionChatProposal),
    /** Why the reply proposed no edits, or why its tool input failed the check. */
    problem: z.string().nullable(),
  }),
  /** Chat is off (no key or provider off): the reason. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the ask wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type SectionChatTurnResult = z.infer<typeof SectionChatTurnResult>;

/** One server-sent event of a streamed turn: reply text as it comes, then the result. */
export const SectionChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("fetch"), url: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal("result"), result: SectionChatTurnResult }),
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type SectionChatStreamEvent = z.infer<typeof SectionChatStreamEvent>;

/** Spread into `Project`: null and empty until Andy sends his first ask. */
export const projectSectionChatFields = {
  sectionChat: BriefChat.nullable().default(null),
  sectionChatProposals: z.array(SectionChatProposal).max(L.proposals).default([]),
};
/** Spread into `ProjectPatch` (storage only; set by the service). */
export const projectSectionChatPatch = {
  sectionChat: BriefChat.nullable().optional(),
  sectionChatProposals: z.array(SectionChatProposal).max(L.proposals).optional(),
};

/** The JSON Schema of `propose_edits`' input, for the model (checked again with the Zod schema). */
export function sectionChatEditsJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(SectionChatEditsInput, { io: "input" });
  delete schema.$schema;
  return schema;
}
