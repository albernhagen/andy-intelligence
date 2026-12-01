import {
  chatErrorBilled,
  chatRequestRefusal,
  type ChatEvent,
  type ChatModel,
  type ChatTurnRequest,
  type ChatTurnResult,
  type ChatUsage,
} from "../ports/chat-model";

/** What the fake model does: stream `chunks` (and fetch `fetched`), or answer a provider status. */
export type FakeChatAnswer =
  | {
      chunks: string[];
      usage: ChatUsage | null;
      stop?: "end" | "max_tokens" | "paused" | "refused";
      /** URLs fetched before the text; each is checked against the request's hosts. */
      fetched?: string[];
      /** The output tool's input; returned only when the request offers an output tool. */
      toolInput?: unknown;
    }
  | { status: number; reason?: string };

/** Records turns and answers with `answer`; `enabled: false` behaves as no key configured. */
export class InMemoryChatModel implements ChatModel {
  readonly calls: ChatTurnRequest[] = [];

  constructor(
    public answer: FakeChatAnswer = {
      chunks: ["ok"],
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        fetches: 0,
      },
    },
    public enabled = true,
  ) {}

  async available(): Promise<boolean> {
    return this.enabled;
  }

  async turn(
    request: ChatTurnRequest,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ChatTurnResult> {
    if (!this.enabled) return { outcome: "off" };
    const refused = chatRequestRefusal(request);
    if (refused) {
      return { outcome: "error", status: null, reason: refused, usage: null, billed: false };
    }
    this.calls.push(structuredClone(request));
    if ("status" in this.answer) {
      const { status, reason } = this.answer;
      return {
        outcome: "error",
        status,
        reason: reason ?? `provider answered ${status}`,
        usage: null,
        billed: chatErrorBilled(status),
      };
    }
    for (const url of (this.answer.fetched ?? []).slice(0, request.maxFetches)) {
      const host = new URL(url).hostname;
      const ok = request.fetchHosts.some((h) => host === h || host.endsWith(`.${h}`));
      onEvent({ type: "fetch", url, ok });
    }
    for (const text of this.answer.chunks) onEvent({ type: "text", text });
    return {
      outcome: "ok",
      text: this.answer.chunks.join(""),
      stop: this.answer.stop ?? "end",
      usage: this.answer.usage,
      toolInput: request.outputTool ? (this.answer.toolInput ?? null) : null,
    };
  }
}
