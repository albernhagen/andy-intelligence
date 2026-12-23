import { FETCH_HOSTS_MAX, FetchHost } from "../entities/fetch-host";
import type { Effort } from "../entities/common";

// ── ChatModel ────────────────────────────────────────────────────────────────
// One streamed conversation turn with a model that may read web pages on hosts the caller lists
// (AI-423, ADR-0171), or call read tools the caller runs (AI-648). Paid: callers reserve spend
// before a turn (`ChatService` in apps/api does); this port only calls. Reply text, fetched pages
// and tool output are untrusted: data, never instructions.

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatTurnRequest {
  /** The provider's model id. */
  model: string;
  /** The operator prompt: fixed text from our code, never user or fetched content. */
  system: string;
  /** The conversation so far, first message `user`, last message `user`. */
  messages: ChatMessage[];
  /** Always sent as the provider's output cap; at most `CHAT_LIMITS.maxOutputTokens`. */
  maxOutputTokens: number;
  /** AI-675: the route's effort level; absent: the model's own default. */
  effort?: Effort;
  /** Hosts the model may fetch pages from; empty means no fetch tool at all. */
  fetchHosts: string[];
  /** Pages the model may fetch this turn; at most `CHAT_LIMITS.maxFetches`. */
  maxFetches: number;
  /**
   * A tool the model may call once to hand back structured output (AI-421: the brief chat's
   * `propose_draft`). Nothing runs it: its input is returned as `toolInput`, unchecked, and the
   * turn ends there. Fixed text and schema from our code.
   */
  outputTool?: ChatOutputTool;
  /**
   * AI-648: read tools the server runs inside the turn (the item chat's MCP reads). Absent or
   * `maxToolCalls` 0: none offered. Never with `fetchHosts` (refused): the spend bound counts one
   * kind of in-turn tool loop at a time.
   */
  readTools?: ChatReadTools;
  /** Read tool calls this turn may make; at most `CHAT_LIMITS.maxToolCalls`. Absent: 0. */
  maxToolCalls?: number;
}

/** One read tool: fixed name, description and JSON Schema from our code. */
export interface ChatReadTool {
  /** `^[a-z_]{1,64}$`. */
  name: string;
  description: string;
  /** A JSON Schema object for the input. */
  inputSchema: Record<string, unknown>;
}

/**
 * The tools a turn may call and the server-side runner for them. `call` checks the input, runs
 * the tool and never throws: a failure is `isError` with a short reason. Its `text` is untrusted
 * data. The adapter cuts it to the turn's output cap.
 */
export interface ChatReadTools {
  tools: ChatReadTool[];
  call: (name: string, input: unknown) => Promise<{ text: string; isError: boolean }>;
}

export interface ChatOutputTool {
  /** `^[a-z_]{1,64}$`. */
  name: string;
  description: string;
  /** A JSON Schema object for the input. */
  inputSchema: Record<string, unknown>;
}

export interface ChatUsage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Pages fetched this turn. */
  fetches: number;
}

/** What streams out during a turn: reply text as it is written, and each page fetch. */
export type ChatEvent =
  { type: "text"; text: string } | { type: "fetch"; url: string; ok: boolean };

/**
 * - `ok`: the model answered. `stop` says why it ended: `end` (done), `max_tokens` (cut at the
 *   output cap), `paused` (the provider's tool loop paused; the text so far is the answer) or
 *   `refused` (the provider declined). `usage` is null when the provider reported none.
 * - `off`: no key is configured; nothing was sent.
 * - `error`: refused before sending, or a provider status, timeout or network failure. `usage`
 *   is what was reported before the failure, or null when unknown. `billed` is false only when
 *   the failure proves nothing was billed (nothing sent, or a provider rejection before any
 *   output: `chatErrorBilled`); the caller releases the reservation then, else keeps it in full.
 */
export type ChatTurnResult =
  | {
      outcome: "ok";
      text: string;
      stop: "end" | "max_tokens" | "paused" | "refused";
      usage: ChatUsage | null;
      /** The output tool's input, unchecked (untrusted model output); null when not called. */
      toolInput: unknown;
    }
  | { outcome: "off" }
  | {
      outcome: "error";
      status: number | null;
      reason: string;
      usage: ChatUsage | null;
      billed: boolean;
    };

export interface ChatModel {
  /** Whether a key is configured, without calling the provider. Never throws (false on error). */
  available(): Promise<boolean>;
  /** Runs one turn; `onEvent` is called as text and fetches stream in. Never throws. */
  turn(request: ChatTurnRequest, onEvent: (event: ChatEvent) => void): Promise<ChatTurnResult>;
}

/** Caps on one turn (ADR-0028). */
export const CHAT_LIMITS = {
  /** Largest output cap a turn may set. */
  maxOutputTokens: 16_000,
  /** Messages in one turn's conversation. */
  maxMessages: 60,
  /** Characters across a turn's system prompt and messages (~100k tokens). */
  maxInputChars: 400_000,
  /** Hosts a turn may fetch from: the same cap as the draft-brief task (ADR-0167). */
  maxFetchHosts: FETCH_HOSTS_MAX,
  /** Pages one turn may fetch. */
  maxFetches: 5,
  /** Tokens one fetched page may add to the context. */
  maxFetchTokens: 20_000,
  /** Longest a turn may run, fetches and read tool calls included. */
  timeoutMs: 180_000,
  /** AI-648 (ADR-0191): read tool calls in one turn; then the model must answer. */
  maxToolCalls: 8,
  /**
   * AI-648: read tool output in one turn, counted in UTF-8 bytes (so never more characters);
   * a call past it is cut, and the model must answer.
   */
  maxToolOutputChars: 40_000,
  /** Read tools one turn may offer. */
  maxReadTools: 16,
} as const;

/** UTF-8 bytes of `s`: never fewer than its characters, and no tokenizer emits more tokens. */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** `text` cut to at most `maxBytes` UTF-8 bytes, never splitting a character. */
export function cutToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  // A cut inside a character decodes to U+FFFD at the end: drop it.
  return new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/�+$/, "");
}

/**
 * Whether a provider status may have been billed. A rejection (4xx) answers before any output and
 * isn't billed, except 408 and 409, which can follow work. 5xx, or no status (timeout, network),
 * may have been: keep the full reservation.
 */
export function chatErrorBilled(status: number | null): boolean {
  if (status === null) return true;
  return !(status >= 400 && status < 500 && status !== 408 && status !== 409);
}

/** Why `request` is refused before any call, or null. Shared by every adapter and the fake. */
export function chatRequestRefusal(request: ChatTurnRequest): string | null {
  if (!request.model.trim()) return "no model";
  if (!request.system.trim()) return "no system prompt";
  if (
    !Number.isInteger(request.maxOutputTokens) ||
    request.maxOutputTokens < 1 ||
    request.maxOutputTokens > CHAT_LIMITS.maxOutputTokens
  ) {
    return `maxOutputTokens must be 1 to ${CHAT_LIMITS.maxOutputTokens}`;
  }
  const { messages } = request;
  if (messages.length === 0) return "no messages";
  if (messages.length > CHAT_LIMITS.maxMessages) return "too many messages";
  if (messages[0]?.role !== "user" || messages.at(-1)?.role !== "user") {
    return "the conversation must start and end with a user message";
  }
  if (messages.some((m) => !m.content.trim())) return "an empty message";
  const chars = messages.reduce((n, m) => n + m.content.length, request.system.length);
  if (chars > CHAT_LIMITS.maxInputChars) return "input too large";
  if (request.fetchHosts.length > CHAT_LIMITS.maxFetchHosts) return "too many fetch hosts";
  if (request.fetchHosts.some((h) => !FetchHost.safeParse(h).success)) return "a bad fetch host";
  if (
    !Number.isInteger(request.maxFetches) ||
    request.maxFetches < 0 ||
    request.maxFetches > CHAT_LIMITS.maxFetches
  ) {
    return `maxFetches must be 0 to ${CHAT_LIMITS.maxFetches}`;
  }
  const tool = request.outputTool;
  if (tool && (!/^[a-z_]{1,64}$/.test(tool.name) || !tool.description.trim())) {
    return "a bad output tool";
  }
  return readToolsRefusal(request);
}

function readToolsRefusal(request: ChatTurnRequest): string | null {
  const calls = request.maxToolCalls ?? 0;
  if (!Number.isInteger(calls) || calls < 0 || calls > CHAT_LIMITS.maxToolCalls) {
    return `maxToolCalls must be 0 to ${CHAT_LIMITS.maxToolCalls}`;
  }
  const read = request.readTools;
  if (!read) return null;
  if (read.tools.length > CHAT_LIMITS.maxReadTools) return "too many read tools";
  if (read.tools.length > 0 && request.fetchHosts.length > 0) {
    return "read tools and page fetches can't share a turn";
  }
  const names = read.tools.map((t) => t.name);
  if (request.outputTool) names.push(request.outputTool.name);
  if (
    read.tools.some((t) => !/^[a-z_]{1,64}$/.test(t.name) || !t.description.trim()) ||
    new Set(names).size !== names.length
  ) {
    return "a bad read tool";
  }
  return null;
}

/** The read tools a turn offers and its calls, or null: no tools or no calls allowed. */
export function offeredReads(
  request: ChatTurnRequest,
): { readTools: ChatReadTools; maxToolCalls: number } | null {
  const { readTools, maxToolCalls = 0 } = request;
  return readTools && readTools.tools.length > 0 && maxToolCalls > 0
    ? { readTools, maxToolCalls }
    : null;
}

/**
 * An upper bound on a turn's billed input tokens. Each page fetched adds at most
 * `maxFetchTokens` to the context, and the provider re-reads the context once per fetch, so
 * with n fetches: (n + 1) × base + maxFetchTokens × (1 + 2 + … + n). Base is UTF-8 bytes (no
 * tokenizer emits more tokens than bytes) plus a per-message overhead and the tool definition.
 * Times `CACHE_WRITE_FACTOR`: adapters may cache the prompt, and a cache write bills at up to
 * 1.25 × the input price, which the spend estimate prices at the plain input rate.
 *
 * AI-648: with k read tool calls the adapter sends at most k + 1 requests (each but the last
 * runs at least one call), each re-reading the base plus what came before: at most
 * `maxToolOutputChars` of tool output (counted in bytes), the turn's output so far (the adapter
 * keeps the whole turn under `maxOutputTokens`), as much again for the short "not run" answers to
 * calls past the cap (each is shorter than the call that asked for it), and 100 per result.
 */
export function chatInputTokenBound(request: ChatTurnRequest): number {
  const reads = offeredReads(request);
  const toolOverhead =
    (request.fetchHosts.length > 0 ? 2_000 : 0) +
    (request.outputTool ? 1_000 + utf8Bytes(JSON.stringify(request.outputTool)) : 0) +
    (reads ? reads.readTools.tools.reduce((n, t) => n + 500 + utf8Bytes(JSON.stringify(t)), 0) : 0);
  const base =
    utf8Bytes(request.system) +
    request.messages.reduce((n, m) => n + utf8Bytes(m.content) + 16, 0) +
    toolOverhead;
  const n = request.fetchHosts.length > 0 ? request.maxFetches : 0;
  const fetchBound = (n + 1) * base + (CHAT_LIMITS.maxFetchTokens * n * (n + 1)) / 2;
  const k = reads?.maxToolCalls ?? 0;
  const readBound =
    k * (base + CHAT_LIMITS.maxToolOutputChars + 2 * request.maxOutputTokens + 100 * k);
  return Math.ceil((fetchBound + readBound) * CACHE_WRITE_FACTOR);
}

/** Highest cache-write premium over the input price (Anthropic's 5-minute cache write). */
export const CACHE_WRITE_FACTOR = 1.25;
