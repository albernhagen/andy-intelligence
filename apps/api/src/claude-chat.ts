import Anthropic from "@anthropic-ai/sdk";
import {
  CHAT_LIMITS,
  chatErrorBilled,
  chatRequestRefusal,
  cutToUtf8Bytes,
  offeredReads,
  utf8Bytes,
  type ChatEvent,
  type ChatModel,
  type ChatReadTools,
  type ChatTurnRequest,
  type ChatTurnResult,
  type ChatUsage,
} from "@andy/contracts";

/**
 * The `ChatModel` port's Claude API adapter (AI-423, ADR-0171). One streamed Messages API call per
 * turn. Tools: Anthropic's server-side web fetch, limited to the caller's hosts
 * (`allowed_domains`), so pages are fetched by Anthropic, never from our network (no hosts: no
 * fetch tool); and the caller's output tool, which nothing runs: its input is handed back
 * (AI-421); and the caller's read tools (AI-648), run here between requests: a turn that calls
 * them is several requests, at most one per call plus the answer, at most
 * `CHAT_LIMITS.maxToolCalls` calls and `maxToolOutputChars` of their output, all requests within
 * the one output cap. Past a cap the model must answer (`tool_choice: none`). No retries (a
 * retried call may be billed twice), one deadline per turn.
 *
 * The key is read at call time from a secret by name, never from the request, and never logged.
 * Reply text and fetched pages are untrusted: only text, fetch URLs and usage leave this file.
 */

/** Secret Manager secret ID for the key (Terraform `google_secret_manager_secret.claude_api_key`). */
export const CLAUDE_API_KEY_SECRET = "claude-api-key";

export interface ClaudeChatConfig {
  /** The key, read fresh on each turn; null or blank means no key (the turn is `off`). */
  readKey: () => Promise<string | null>;
  /** Test seam: builds the client. Tests pass a fake; nothing in CI reaches the network. */
  client?: (apiKey: string) => Pick<Anthropic, "messages">;
}

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) =>
  console.log(JSON.stringify({ severity, message, component: "claude-chat", ...fields }));

/** The provider's usage as ours; null when it reported none. */
export function chatUsageOf(usage: Anthropic.Usage | null | undefined): ChatUsage | null {
  if (!usage) return null;
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    fetches: usage.server_tool_use?.web_fetch_requests ?? 0,
  };
}

/** Two requests' usage as one turn's; null only when neither reported any. */
function addUsage(a: ChatUsage | null, b: ChatUsage | null): ChatUsage | null {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    fetches: a.fetches + b.fetches,
  };
}

/** The answer to a read call past the turn's cap: nothing ran. */
const NOT_RUN = `Not run: this turn's read cap is reached (${CHAT_LIMITS.maxToolCalls} calls or ${CHAT_LIMITS.maxToolOutputChars.toLocaleString("en-US")} characters). Answer with what you have.`;

/**
 * Runs one read call within the turn's deadline: a timeout throws (the turn fails as timed out),
 * a throw from the call (the port says never) reads as a failed call.
 */
async function runRead(
  reads: ChatReadTools,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  let onAbort = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("the turn timed out"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      reads.call(name, input).catch((err: unknown) => {
        log("ERROR", "chat read tool threw", { tool: name, error: String(err) });
        return { text: "the read failed", isError: true };
      }),
      timedOut,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const STOP: Partial<Record<Anthropic.StopReason, "end" | "max_tokens" | "paused" | "refused">> = {
  end_turn: "end",
  stop_sequence: "end",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  pause_turn: "paused",
  refusal: "refused",
};

export class ClaudeChatModel implements ChatModel {
  private readonly makeClient: (apiKey: string) => Pick<Anthropic, "messages">;

  constructor(private readonly config: ClaudeChatConfig) {
    this.makeClient =
      config.client ??
      ((apiKey) => new Anthropic({ apiKey, maxRetries: 0, timeout: CHAT_LIMITS.timeoutMs }));
  }

  async available(): Promise<boolean> {
    try {
      return Boolean((await this.config.readKey())?.trim());
    } catch (err) {
      log("ERROR", "Claude API key unreadable", { error: String(err) });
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

    let apiKey: string | null;
    try {
      apiKey = (await this.config.readKey())?.trim() || null;
    } catch (err) {
      log("ERROR", "Claude API key unreadable", { error: String(err) });
      return {
        outcome: "error",
        status: null,
        reason: "the key can't be read",
        usage: null,
        billed: false,
      };
    }
    if (!apiKey) return { outcome: "off" };

    const tools: Anthropic.ToolUnion[] =
      request.fetchHosts.length > 0 && request.maxFetches > 0
        ? [
            {
              type: "web_fetch_20260209",
              name: "web_fetch",
              allowed_domains: request.fetchHosts,
              max_uses: request.maxFetches,
              max_content_tokens: CHAT_LIMITS.maxFetchTokens,
            },
          ]
        : [];
    const out = request.outputTool;
    if (out) {
      tools.push({
        name: out.name,
        description: out.description,
        input_schema: out.inputSchema as Anthropic.Tool.InputSchema,
      });
    }
    // AI-648: read tools the server runs between requests, under the turn's caps.
    const offered = offeredReads(request);
    const reads = offered?.readTools ?? null;
    const maxCalls = offered?.maxToolCalls ?? 0;
    for (const t of reads?.tools ?? []) {
      tools.push({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      });
    }
    const readNames = new Set(reads?.tools.map((t) => t.name) ?? []);

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CHAT_LIMITS.timeoutMs);
    const text: string[] = [];
    let streamed = false;
    const messages: Anthropic.MessageParam[] = request.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    let usage: ChatUsage | null = null;
    let outputLeft = request.maxOutputTokens;
    let calls = 0;
    let outputBytes = 0;
    try {
      const client = this.makeClient(apiKey);
      // At most one request per read call plus the answer; the bound is a backstop.
      for (let round = 0; ; round++) {
        const capped = calls >= maxCalls || outputBytes >= CHAT_LIMITS.maxToolOutputChars;
        const last = text.at(-1);
        if (round > 0 && last !== undefined && !last.endsWith("\n")) {
          text.push("\n\n");
          onEvent({ type: "text", text: "\n\n" });
        }
        const stream = client.messages.stream(
          {
            model: request.model,
            max_tokens: outputLeft,
            // AI-675: the route's effort level; unset keeps the model's default.
            ...(request.effort ? { output_config: { effort: request.effort } } : {}),
            system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
            messages,
            ...(tools.length > 0 ? { tools } : {}),
            // Past a cap the tools stay defined (earlier calls name them) but can't be called.
            ...(reads && capped ? { tool_choice: { type: "none" as const } } : {}),
          },
          { signal: abort.signal },
        );
        for await (const event of stream) {
          streamed = true;
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            text.push(event.delta.text);
            onEvent({ type: "text", text: event.delta.text });
          } else if (
            event.type === "content_block_start" &&
            event.content_block.type === "web_fetch_tool_result"
          ) {
            const content = event.content_block.content;
            if (content.type === "web_fetch_result") {
              onEvent({ type: "fetch", url: content.url, ok: true });
            } else {
              onEvent({ type: "fetch", url: "", ok: false });
            }
          }
        }
        const message = await stream.finalMessage();
        // The provider may report no usage: then no output is left to spend.
        const reported = chatUsageOf(message.usage);
        usage = addUsage(usage, reported);
        outputLeft -= reported?.outputTokens ?? outputLeft;
        const { content } = message;
        const called = out
          ? content.find((b) => b.type === "tool_use" && b.name === out.name)
          : undefined;
        const uses = content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && readNames.has(b.name),
        );
        const more =
          !called &&
          !capped &&
          message.stop_reason === "tool_use" &&
          uses.length > 0 &&
          outputLeft > 0 &&
          round <= maxCalls;
        if (!more) {
          const stop =
            message.stop_reason === "tool_use" && uses.length > 0 && !called
              ? "max_tokens"
              : ((message.stop_reason && STOP[message.stop_reason]) ?? "end");
          const toolInput = called?.type === "tool_use" ? called.input : null;
          log("INFO", "chat turn done", {
            model: request.model,
            stop,
            usage,
            tool: toolInput !== null,
            reads: calls,
            readBytes: outputBytes,
          });
          return { outcome: "ok", text: text.join(""), stop, usage, toolInput };
        }
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const use of uses) {
          if (!reads || calls >= maxCalls || outputBytes >= CHAT_LIMITS.maxToolOutputChars) {
            results.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: NOT_RUN,
              is_error: true,
            });
            continue;
          }
          calls++;
          const result = await runRead(reads, use.name, use.input, abort.signal);
          const cut = cutToUtf8Bytes(result.text, CHAT_LIMITS.maxToolOutputChars - outputBytes);
          outputBytes += utf8Bytes(cut);
          // Tool names only: inputs and output are untrusted and may echo the request.
          log("INFO", "chat read tool ran", { tool: use.name, ok: !result.isError });
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: cut || "(no output)",
            ...(result.isError ? { is_error: true } : {}),
          });
        }
        messages.push(
          { role: "assistant", content: content as Anthropic.ContentBlockParam[] },
          { role: "user", content: results },
        );
      }
    } catch (err) {
      const status = err instanceof Anthropic.APIError ? (err.status ?? null) : null;
      const reason = abort.signal.aborted
        ? "the turn timed out"
        : err instanceof Anthropic.APIError
          ? `the Claude API answered ${status ?? "an error"}`
          : "the Claude API call failed";
      // Never the error body or message: it may echo the request.
      log("WARNING", "chat turn failed", { model: request.model, status, reason });
      // Usage is unknown once a stream has started: the caller keeps the full reservation.
      // A rejection before any streamed output wasn't billed; anything else may have been.
      const billed = streamed || chatErrorBilled(status);
      return { outcome: "error", status, reason, usage: null, billed };
    } finally {
      clearTimeout(timer);
    }
  }
}
