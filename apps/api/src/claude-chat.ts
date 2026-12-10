import Anthropic from "@anthropic-ai/sdk";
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

/**
 * The `ChatModel` port's Claude API adapter (AI-423, ADR-0171). One streamed Messages API call per
 * turn. Tools: Anthropic's server-side web fetch, limited to the caller's hosts
 * (`allowed_domains`), so pages are fetched by Anthropic, never from our network (no hosts: no
 * fetch tool); and the caller's output tool, which nothing runs: its input is handed back
 * (AI-421). No retries (a retried call may be billed twice), one deadline per turn.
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

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CHAT_LIMITS.timeoutMs);
    const text: string[] = [];
    let streamed = false;
    try {
      const stream = this.makeClient(apiKey).messages.stream(
        {
          model: request.model,
          max_tokens: request.maxOutputTokens,
          // AI-675: the route's effort level; unset keeps the model's default.
          ...(request.effort ? { output_config: { effort: request.effort } } : {}),
          system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
          messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
          ...(tools.length > 0 ? { tools } : {}),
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
      const usage = chatUsageOf(message.usage);
      const stop = (message.stop_reason && STOP[message.stop_reason]) ?? "end";
      const called = out
        ? (message.content ?? []).find((b) => b.type === "tool_use" && b.name === out.name)
        : undefined;
      const toolInput = called?.type === "tool_use" ? called.input : null;
      log("INFO", "chat turn done", {
        model: request.model,
        stop,
        usage,
        tool: toolInput !== null,
      });
      return { outcome: "ok", text: text.join(""), stop, usage, toolInput };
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
