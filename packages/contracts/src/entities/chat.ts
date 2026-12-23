import { z } from "zod";
import { StoredChat, ChatStatus } from "./stored-chat";
import { MilestoneId } from "./milestone";
import { Timestamp } from "./common";

/**
 * Chat with Andy Intelligence (AI-645, ADR-0234): one drawer, opened on an item (the anchor),
 * with one stored conversation per anchor on the project. Each turn is one model call through
 * the chat gateway (step `chat`, the model from routing) that sees the anchor's context, built
 * on the server and read again every turn. The model can only propose actions (AI-646): each is
 * stored, and runs only when Andy confirms it. Reply text and proposals are untrusted model
 * output.
 */

export const ITEM_CHAT_LIMITS = {
  /** One message from Andy. */
  message: 8_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 200_000,
  /** Spend across one conversation, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap. */
  maxOutputTokens: 8_000,
  /** No fetching: the chat reads only the anchor's context. */
  maxFetches: 0,
  fetchedPerTurn: 10,
  url: 2_000,
  /** The anchor's newest ticket events in its context. */
  events: 20,
  /** One text field of the context (a body, a run's report); longer is cut. */
  field: 6_000,
  /** A failed agent task's log in its context (AI-647): its last lines, read once per chat. */
  logLines: 200,
  /** Characters of that log read from the code host; one line is cut past `field`/10. */
  logChars: 40_000,
  /** Proposals one turn may hand back (AI-646); more are dropped. */
  proposalsPerTurn: 5,
  /** Proposals kept on one conversation, the newest. */
  proposals: 40,
  /** One proposal's arguments as JSON, characters. */
  args: 4_000,
  /** One proposal's reason, and its plain-words summary. */
  why: 300,
  /** What a confirmed proposal's action returned, or why it was dropped or refused. */
  result: 2_000,
} as const;

/**
 * What a conversation is about, as one string: `project`, `ticket:<KEY>` (epics too),
 * `run:<run id>` or `milestone:<milestone id>`. The same string keys the stored conversation, so
 * the web and MCP reach the same one.
 */
export const ChatAnchorRef = z
  .string()
  .trim()
  .regex(
    /^(project|ticket:[A-Z][A-Z0-9]{0,9}-\d+|run:[A-Za-z0-9_-]{1,128}|milestone:[A-Za-z0-9_-]{1,64})$/,
    'Invalid anchor: "project", "ticket:AI-7", "run:<id>" or "milestone:<id>"',
  );
export type ChatAnchorRef = z.infer<typeof ChatAnchorRef>;

export const ChatAnchor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project") }),
  z.object({ kind: z.literal("ticket"), key: z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/) }),
  z.object({ kind: z.literal("run"), runId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
  z.object({ kind: z.literal("milestone"), milestoneId: MilestoneId }),
]);
export type ChatAnchor = z.infer<typeof ChatAnchor>;

/**
 * A proposal's state (AI-646). `proposed`: waits for Andy. `dropped`: never offered (a tool that
 * isn't a chat action, args its schema rejects, a cap). `confirming`: Andy confirmed it and it is
 * running. `done` or `failed`: what the action returned. `dismissed`: Andy said no. `stale`: the
 * anchor changed after it was proposed, so the confirm was refused.
 */
export const ChatProposalStatus = z.enum([
  "proposed",
  "dropped",
  "confirming",
  "done",
  "failed",
  "dismissed",
  "stale",
]);
export type ChatProposalStatus = z.infer<typeof ChatProposalStatus>;

/** One action the model proposed: an MCP tool that opted in, its args, and why. */
export const ChatProposal = z.object({
  id: z.string().min(1).max(64),
  /** The MCP tool's name, as the model gave it (cut to 64 characters). */
  tool: z.string().max(64),
  /** The args as the tool's own input schema parsed them; `{}` when dropped unparsed. */
  args: z.record(z.string(), z.unknown()),
  /** The model's one-line reason. Untrusted. */
  why: z.string().max(ITEM_CHAT_LIMITS.why),
  /** What it changes, in plain words, written by the server from the tool and args. */
  summary: z.string().max(ITEM_CHAT_LIMITS.why),
  /** The chat turn (run) that proposed it. */
  runId: z.string().min(1).nullable(),
  /**
   * The anchor's version when it was proposed (a ticket's or milestone's `updatedAt`, a run's
   * status); null for the project anchor. A confirm is refused when it changed.
   */
  anchorVersion: z.string().max(200).nullable(),
  /**
   * The version of what the action changes when it was proposed: the `ticket` its args name (its
   * `updatedAt`) or the question `answer_question` answers (its status). A confirm is refused when
   * it changed. Null or absent: the action names neither.
   */
  targetVersion: z.string().max(200).nullable().optional(),
  proposedAt: Timestamp,
  status: ChatProposalStatus,
  /** What the action returned, or why it was dropped, refused or failed; null while proposed. */
  result: z.string().max(ITEM_CHAT_LIMITS.result).nullable(),
  settledAt: Timestamp.nullable(),
  /** When Andy's confirm claimed it (`confirming`); one claimed too long ago can be closed. */
  claimedAt: Timestamp.nullable().optional(),
});
export type ChatProposal = z.infer<typeof ChatProposal>;

/** A stored Chat with Andy Intelligence conversation: the messages and its proposals. */
export const ItemStoredChat = StoredChat.extend({
  proposals: z.array(ChatProposal).max(ITEM_CHAT_LIMITS.proposals).default([]),
});
export type ItemStoredChat = z.infer<typeof ItemStoredChat>;

/** One stored conversation: its anchor and the conversation. */
export const ItemChatRecord = z.object({
  anchor: ChatAnchorRef,
  chat: ItemStoredChat,
});
export type ItemChatRecord = z.infer<typeof ItemChatRecord>;

/** `POST /api/projects/:id/chat`: one message from Andy about the anchor. */
export const ItemChatTurnRequest = z.strictObject({
  anchor: ChatAnchorRef,
  message: z.string().trim().min(1).max(ITEM_CHAT_LIMITS.message),
});
export type ItemChatTurnRequest = z.infer<typeof ItemChatTurnRequest>;

/** `GET /api/projects/:id/chat?anchor=…`: the conversation and whether chat is on. */
export const ItemChatView = z.object({
  anchor: ChatAnchorRef,
  /** What the anchor is, in a few words ("AI-7: Fix the login"), for the drawer's chip. */
  label: z.string(),
  status: ChatStatus,
  chat: ItemStoredChat.nullable(),
});
export type ItemChatView = z.infer<typeof ItemChatView>;

/** A finished turn: the reply and the stored conversation. */
export const ItemChatTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: ItemStoredChat,
  }),
  /** Chat is off (no key or provider off): the reason. */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type ItemChatTurnResult = z.infer<typeof ItemChatTurnResult>;

/** One server-sent event of a streamed turn: reply text as it comes, then the result. */
export const ItemChatStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("fetch"), url: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal("result"), result: ItemChatTurnResult }),
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type ItemChatStreamEvent = z.infer<typeof ItemChatStreamEvent>;

/**
 * `POST /api/projects/:id/chat/proposals/:proposalId` and MCP `chat_confirm` (AI-646): Andy's
 * Confirm or Dismiss on one proposal.
 */
export const ChatProposalDecision = z.strictObject({
  anchor: ChatAnchorRef,
  decision: z.enum(["confirm", "dismiss"]),
});
export type ChatProposalDecision = z.infer<typeof ChatProposalDecision>;

/** The settled proposal and the stored conversation after it. */
export const ChatProposalSettled = z.object({
  proposal: ChatProposal,
  chat: ItemStoredChat.nullable(),
});
export type ChatProposalSettled = z.infer<typeof ChatProposalSettled>;
