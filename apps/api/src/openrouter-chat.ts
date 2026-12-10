import {
  CHAT_LIMITS,
  chatErrorBilled,
  chatRequestRefusal,
  type ChatEvent,
  type ChatModel,
  type ChatTurnRequest,
  type ChatTurnResult,
  type ChatUsage,
} from "@andy/contracts";
import { z } from "zod";
import { OPENROUTER_URL } from "./openrouter";

/**
 * The `ChatModel` port's OpenRouter adapter (AI-650, ADR-0234). One streamed OpenAI-compatible
 * chat completion per turn over `fetch`. No web fetch: the route never offers a fetch tool, and a
 * request's hosts are ignored. The caller's output tool goes out as a function tool that nothing
 * runs: its arguments are handed back (as the Claude adapter's). No retries (a retried call may
 * be billed twice), one deadline per turn.
 *
 * The key is read at call time from the existing OpenRouter secret by name, never from the
 * request, and never logged. The stream is untrusted: it is size-capped, each event is
 * schema-checked, and only reply text, the tool's arguments and usage numbers leave this file.
 */

/** Most bytes of one turn's stream read; past it the turn is an error (ADR-0028). */
export const OPENROUTER_CHAT_MAX_STREAM_BYTES = 4_194_304;

export interface OpenRouterChatConfig {
  /** The key, read fresh on each turn; null or blank means no key (the turn is `off`). */
  readKey: () => Promise<string | null>;
  /** Test seam: the HTTP client. Tests pass a mock; nothing in CI reaches the network. */
  fetch?: typeof fetch;
}

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) =>
  console.log(JSON.stringify({ severity, message, component: "openrouter-chat", ...fields }));

const count = z.number().int().nonnegative();

/** The fields of one stream event we read; everything else is ignored. */
const Chunk = z.object({
  /** OpenRouter can report a failure inside the stream. */
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().int().nonnegative().max(64).optional(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .nullish(),
                }),
              )
              .nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z
    .object({
      prompt_tokens: count,
      completion_tokens: count,
      prompt_tokens_details: z
        .object({ cached_tokens: count.nullish(), cache_write_tokens: count.nullish() })
        .nullish(),
    })
    .nullish(),
});
type Chunk = z.infer<typeof Chunk>;

/** The provider's usage as ours: `prompt_tokens` counts cached tokens too, so they come off. */
export function openRouterUsageOf(usage: Chunk["usage"]): ChatUsage | null {
  if (!usage) return null;
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = usage.prompt_tokens_details?.cache_write_tokens ?? 0;
  return {
    inputTokens: Math.max(0, usage.prompt_tokens - cacheRead - cacheWrite),
    outputTokens: usage.completion_tokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    fetches: 0,
  };
}

const STOP: Readonly<Record<string, "end" | "max_tokens" | "refused">> = {
  stop: "end",
  tool_calls: "end",
  length: "max_tokens",
  content_filter: "refused",
};

/** A failure in the middle of a stream: the turn may have been billed. */
class StreamError extends Error {}

export class OpenRouterChatModel implements ChatModel {
  private readonly fetch: typeof fetch;

  constructor(private readonly config: OpenRouterChatConfig) {
    this.fetch = config.fetch ?? globalThis.fetch;
  }

  async available(): Promise<boolean> {
    try {
      return Boolean((await this.config.readKey())?.trim());
    } catch (err) {
      log("ERROR", "OpenRouter key unreadable", { error: String(err) });
      return false;
    }
  }

  async turn(
    request: ChatTurnRequest,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ChatTurnResult> {
    const refused = chatRequestRefusal(request);
    if (refused) {
      return { outcome: "error", status: null, reason: refused, usage: null, billed: false };
    }

    let key: string;
    try {
      key = (await this.config.readKey())?.trim() ?? "";
    } catch (err) {
      log("ERROR", "OpenRouter key unreadable", { error: String(err) });
      const reason = "the key can't be read";
      return { outcome: "error", status: null, reason, usage: null, billed: false };
    }
    if (!key) return { outcome: "off" };

    const out = request.outputTool;
    const body = JSON.stringify({
      model: request.model,
      max_tokens: request.maxOutputTokens,
      stream: true,
      usage: { include: true },
      messages: [
        { role: "system", content: request.system },
        ...request.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      ...(out
        ? {
            tools: [
              {
                type: "function",
                function: {
                  name: out.name,
                  description: out.description,
                  parameters: out.inputSchema,
                },
              },
            ],
          }
        : {}),
    });

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CHAT_LIMITS.timeoutMs);
    const text: string[] = [];
    const toolArgs: string[] = [];
    let status: number | null = null;
    try {
      const res = await this.fetch(OPENROUTER_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body,
        redirect: "error",
        signal: abort.signal,
      });
      status = res.status;
      if (status < 200 || status >= 300 || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        // The provider's error body is not read: it may echo the request.
        const reason = `OpenRouter answered ${status}`;
        log("WARNING", "chat turn failed", { model: request.model, status, reason });
        return { outcome: "error", status, reason, usage: null, billed: chatErrorBilled(status) };
      }

      let usage: ChatUsage | null = null;
      let finish: string | null = null;
      for await (const chunk of events(res.body)) {
        if (chunk.error !== undefined && chunk.error !== null) {
          throw new StreamError("OpenRouter reported an error in the stream");
        }
        for (const choice of chunk.choices ?? []) {
          const piece = choice.delta?.content;
          if (piece) {
            text.push(piece);
            onEvent({ type: "text", text: piece });
          }
          for (const call of choice.delta?.tool_calls ?? []) {
            // Only the first tool call counts: the request offers one tool.
            if ((call.index ?? 0) === 0 && call.function?.arguments) {
              toolArgs.push(call.function.arguments);
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
        if (chunk.usage) usage = openRouterUsageOf(chunk.usage);
      }
      const stop = (finish && Object.hasOwn(STOP, finish) ? STOP[finish] : undefined) ?? "end";
      const toolInput = out && toolArgs.length > 0 ? parseArgs(toolArgs.join("")) : null;
      log("INFO", "chat turn done", {
        model: request.model,
        stop,
        usage,
        tool: toolInput !== null,
      });
      return { outcome: "ok", text: text.join(""), stop, usage, toolInput };
    } catch (err) {
      const reason = abort.signal.aborted
        ? "the turn timed out"
        : err instanceof StreamError
          ? err.message
          : "the OpenRouter call failed";
      // Never the error body or message: it may echo the request.
      log("WARNING", "chat turn failed", { model: request.model, status, reason });
      // Usage is unknown once a stream has started: the caller keeps the full reservation.
      return { outcome: "error", status, reason, usage: null, billed: true };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The tool's arguments as JSON, or null when they don't parse (untrusted model output). */
function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * The stream's server-sent events, parsed. Comment lines (`: OPENROUTER PROCESSING`) and the
 * `[DONE]` marker are skipped; an event that isn't JSON in the expected shape, or a stream past
 * OPENROUTER_CHAT_MAX_STREAM_BYTES, throws.
 */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<Chunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        size += value.byteLength;
        if (size > OPENROUTER_CHAT_MAX_STREAM_BYTES) {
          throw new StreamError("the OpenRouter stream was too large");
        }
        buffered += decoder.decode(value, { stream: true });
      }
      if (done) buffered += decoder.decode();
      const lines = buffered.split("\n");
      buffered = done ? "" : (lines.pop() ?? "");
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice("data:".length).trim();
        if (data === "[DONE]") continue;
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          throw new StreamError("an unreadable OpenRouter stream");
        }
        const parsed = Chunk.safeParse(json);
        if (!parsed.success) throw new StreamError("an unreadable OpenRouter stream");
        yield parsed.data;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
