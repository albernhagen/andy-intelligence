import {
  CHAT_LIMITS,
  chatErrorBilled,
  chatRequestRefusal,
  cutToUtf8Bytes,
  offeredReads,
  utf8Bytes,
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
      /**
       * AI-648: read tool calls the model makes before the text, in order; run through the
       * request's `readTools` under the same caps as the real adapter.
       */
      reads?: { name: string; input: unknown }[];
    }
  | { status: number; reason?: string };

/** One read tool call the fake made: what it asked, and what came back (cut to the cap). */
export interface FakeChatRead {
  name: string;
  input: unknown;
  /** Null: not run, the turn's cap was reached. */
  result: { text: string; isError: boolean } | null;
}

/** Records turns and answers with `answer`; `enabled: false` behaves as no key configured. */
export class InMemoryChatModel implements ChatModel {
  readonly calls: ChatTurnRequest[] = [];
  /** AI-648: every read tool call the fake made, across turns. */
  readonly reads: FakeChatRead[] = [];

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
    // `readTools.call` is a function: recorded as is, the rest cloned.
    const { readTools, ...rest } = request;
    this.calls.push({
      ...structuredClone(rest),
      ...(readTools
        ? { readTools: { tools: structuredClone(readTools.tools), call: readTools.call } }
        : {}),
    });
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
    const offered = offeredReads(request);
    if (offered) {
      let calls = 0;
      let bytes = 0;
      for (const read of this.answer.reads ?? []) {
        const capped = calls >= offered.maxToolCalls || bytes >= CHAT_LIMITS.maxToolOutputChars;
        if (capped || !offered.readTools.tools.some((t) => t.name === read.name)) {
          this.reads.push({ ...read, result: null });
          continue;
        }
        calls++;
        const out = await offered.readTools.call(read.name, read.input);
        const text = cutToUtf8Bytes(out.text, CHAT_LIMITS.maxToolOutputChars - bytes);
        bytes += utf8Bytes(text);
        this.reads.push({ ...read, result: { text, isError: out.isError } });
      }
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
