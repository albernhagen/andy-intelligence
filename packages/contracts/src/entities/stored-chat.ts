import { z } from "zod";
import { Timestamp } from "./common";

/**
 * A chat conversation as the control plane stores it (AI-421, ADR-0172): Andy's messages and the
 * model's replies, capped, with what the turns cost. The refine, section and plan chats store
 * theirs in this shape. Reply text is untrusted model output. The brief chat that introduced it
 * was removed (AI-960); a project's stored `briefChat` is dropped on read.
 */

export const STORED_CHAT_LIMITS = {
  /** One message from Andy: long pasted notes fit. */
  message: 60_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one conversation; then he starts over (ADR-0028). */
  rounds: 20,
  /** Pages one turn records. */
  fetchedPerTurn: 10,
  url: 2_000,
} as const;

const L = STORED_CHAT_LIMITS;

export const StoredChatFetch = z.object({
  url: z.string().max(L.url),
  ok: z.boolean(),
});
export type StoredChatFetch = z.infer<typeof StoredChatFetch>;

export const StoredChatMessage = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(L.message),
  at: Timestamp,
  /** The chat run that answered (assistant messages); null for Andy's. */
  runId: z.string().min(1).nullable().default(null),
  /** Pages the model fetched while answering. */
  fetched: z.array(StoredChatFetch).max(L.fetchedPerTurn).default([]),
});
export type StoredChatMessage = z.infer<typeof StoredChatMessage>;

/**
 * A failed agent task's log, read once for a Chat with Andy Intelligence conversation (AI-647)
 * and kept on it, so later turns don't read the code host again. `text` null: the read failed or
 * found no log. Untrusted text: the task's own tools wrote it.
 */
export const StoredChatTaskLog = z.object({
  runId: z.string().min(1).max(128),
  text: z.string().max(40_000).nullable(),
  readAt: Timestamp,
});
export type StoredChatTaskLog = z.infer<typeof StoredChatTaskLog>;

export const StoredChat = z.object({
  /** Andy's and the model's messages in order, a reply after each of his. */
  messages: z.array(StoredChatMessage).max(L.rounds * 2),
  /** What this conversation's turns cost, micro-USD (settled, or a turn's worst case). */
  spentMicroUsd: z.number().int().nonnegative(),
  startedAt: Timestamp,
  updatedAt: Timestamp,
  /**
   * A new random value on every write. A turn writes its result only while the stored value is
   * the one it started from, so a turn that ends after a start-over is dropped.
   */
  rev: z.string().max(64).default(""),
  /** Chat with Andy Intelligence only (AI-647): the anchor's failed task's log, read once. */
  taskLog: StoredChatTaskLog.optional(),
});
export type StoredChat = z.infer<typeof StoredChat>;

/** Whether chat can run for the project now, or why not. */
export const ChatStatus = z.discriminatedUnion("on", [
  z.object({ on: z.literal(true) }),
  z.object({ on: z.literal(false), reason: z.string() }),
]);
export type ChatStatus = z.infer<typeof ChatStatus>;
