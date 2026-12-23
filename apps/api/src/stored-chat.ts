import type {
  StoredChat,
  StoredChatFetch,
  ChatEvent,
  ChatMessage,
  ChatOutputTool,
  ChatReadTools,
} from "@andy/contracts";
import { DomainError, type ChatStep } from "@andy/domain";
import { randomUUID } from "node:crypto";
import type { ChatService, ChatTurnOutcome } from "./chat-service";

/**
 * One turn of a conversation stored on the project (AI-432 the plan chat; the brief chat, AI-421, is gone: AI-960):
 * Andy's message, one Claude turn through the chat gateway (`ChatService`: run, spend
 * reservation, settle), then the conversation and what Claude handed back through the step's
 * output tool are stored together.
 *
 * - A first turn stores an empty conversation before the call, so its spend has a place to land
 *   if it fails, and anything that ends the conversation during the turn changes `rev`.
 * - A failed turn stores nothing but its spend, so Andy can send the same message again.
 * - The result is written only while the stored `rev` is the one the turn started from.
 */

export interface StoredChatLimits {
  reply: number;
  maxOutputTokens: number;
  maxFetches: number;
  /** Spend across the conversation, micro-USD. */
  maxMicroUsd: number;
  fetchedPerTurn: number;
  url: number;
}

export interface StoredChatTurn<TOutput, TValue> {
  chat: ChatService;
  projectId: string;
  step: ChatStep;
  /** The conversation as stored when the turn starts; null: none yet. */
  stored: StoredChat | null;
  /** Andy's message, as it is stored. */
  message: string;
  system: string;
  /** The tool the model hands structured output back through; none: a reply only (AI-645). */
  outputTool?: ChatOutputTool;
  /**
   * Fields kept on the conversation from this turn on (AI-647: the task log read for it), stored
   * with the first write. A failed first turn drops them with its empty conversation.
   */
  keep?: Pick<StoredChat, "taskLog">;
  /** Hosts the turn may fetch; none: no fetching. */
  hosts: string[];
  /** AI-648: read tools the server runs inside the turn; absent: none. */
  readTools?: ChatReadTools;
  /** The conversation as the model sees it. */
  messages: ChatMessage[];
  limits: StoredChatLimits;
  now: () => Date;
  onEvent: (event: ChatEvent) => void;
  /** Checks the output tool's input; `fetched`: every page fetched in the conversation. */
  parse: (
    toolInput: unknown,
    fetched: StoredChatFetch[],
  ) => { output: TOutput | null; problem: string | null };
  /** Writes the conversation (null: remove it) and the output when `expectedRev` is stored. */
  record: (
    expectedRev: string | null,
    chat: StoredChat | null,
    output: { output: TOutput; runId: string } | null,
  ) => Promise<{ stored: boolean; value: TValue }>;
  /** The reply stored when Claude handed back an output and no text. */
  silentReply: string;
  /** Why a turn whose write was dropped failed. */
  droppedReason: string;
  /** Asked again after a first turn's stub conversation couldn't be stored. */
  changedReason: string;
}

export type StoredChatResult<TValue> =
  | {
      kind: "done";
      reply: string;
      stop: Extract<ChatTurnOutcome, { kind: "done" }>["stop"];
      chat: StoredChat;
      value: TValue;
      problem: string | null;
    }
  | { kind: "off"; reason: string }
  | { kind: "failed"; reason: string };

export async function storedChatTurn<TOutput, TValue>(
  t: StoredChatTurn<TOutput, TValue>,
): Promise<StoredChatResult<TValue>> {
  const sentAt = t.now().toISOString();
  const prior: StoredChat = {
    ...(t.stored ?? {
      messages: [],
      spentMicroUsd: 0,
      startedAt: sentAt,
      updatedAt: sentAt,
      rev: randomUUID(),
    }),
    ...t.keep,
  };
  if (!t.stored && !(await t.record(null, prior, null)).stored) {
    throw new DomainError("run_limit", t.changedReason);
  }
  /** Removes the empty conversation a first turn stored, when the turn left nothing in it. */
  const dropEmpty = async () => {
    if (!t.stored) await t.record(prior.rev, null, null);
  };

  const fetched: StoredChatFetch[] = [];
  let outcome: ChatTurnOutcome;
  try {
    outcome = await t.chat.turn({
      projectId: t.projectId,
      step: t.step,
      system: t.system,
      messages: t.messages,
      fetchHosts: t.hosts,
      maxOutputTokens: t.limits.maxOutputTokens,
      maxFetches: t.limits.maxFetches,
      maxMicroUsd: t.limits.maxMicroUsd - prior.spentMicroUsd,
      ...(t.outputTool ? { outputTool: t.outputTool } : {}),
      ...(t.readTools ? { readTools: t.readTools } : {}),
      onEvent: (event) => {
        if (event.type === "fetch" && fetched.length < t.limits.fetchedPerTurn) {
          fetched.push({ url: event.url.slice(0, t.limits.url), ok: event.ok });
        }
        t.onEvent(event);
      },
    });
  } catch (err) {
    await dropEmpty();
    throw err;
  }
  if (outcome.kind === "off") {
    await dropEmpty();
    return { kind: "off", reason: outcome.reason };
  }

  const spent = prior.spentMicroUsd + outcome.spentMicroUsd;
  const at = t.now().toISOString();
  if (outcome.kind === "failed") {
    // Nothing stored but the spend, so the caps still see it and Andy can resend.
    if (outcome.spentMicroUsd > 0) {
      await t.record(
        prior.rev,
        { ...prior, spentMicroUsd: spent, updatedAt: at, rev: randomUUID() },
        null,
      );
    } else {
      await dropEmpty();
    }
    return { kind: "failed", reason: outcome.reason };
  }

  const priorFetches = prior.messages.flatMap((m) => m.fetched);
  const proposed = t.parse(outcome.toolInput, [...priorFetches, ...fetched]);
  const reply =
    outcome.text.trim().slice(0, t.limits.reply) ||
    (proposed.output ? t.silentReply : "(No reply.)");
  const chat: StoredChat = {
    // Fields the caller keeps on the conversation (`keep`) carry over.
    ...prior,
    messages: [
      ...prior.messages,
      { role: "user", text: t.message, at: sentAt, runId: null, fetched: [] },
      { role: "assistant", text: reply, at, runId: outcome.run.id, fetched },
    ],
    spentMicroUsd: spent,
    startedAt: prior.startedAt,
    updatedAt: at,
    rev: randomUUID(),
  };
  const written = await t.record(
    prior.rev,
    chat,
    proposed.output ? { output: proposed.output, runId: outcome.run.id } : null,
  );
  if (!written.stored) return { kind: "failed", reason: t.droppedReason };
  return {
    kind: "done",
    reply,
    stop: outcome.stop,
    chat,
    value: written.value,
    problem: proposed.problem,
  };
}
