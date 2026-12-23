import Anthropic from "@anthropic-ai/sdk";
import {
  CHAT_LIMITS,
  type ChatEvent,
  type ChatReadTools,
  type ChatTurnRequest,
} from "@andy/contracts";
import { chatModelContract } from "@andy/contracts/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeChatModel, chatUsageOf } from "./claude-chat";

/** AI-423: the Claude API adapter, on a fake SDK client. Nothing reaches the network. */

const request: ChatTurnRequest = {
  model: "claude-opus-5-5",
  system: "You help draft a brief.",
  messages: [{ role: "user", content: "secret notes https://example.com" }],
  maxOutputTokens: 2_000,
  fetchHosts: ["example.com"],
  maxFetches: 3,
};

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_input_tokens: 5,
  cache_creation_input_tokens: 7,
  server_tool_use: { web_fetch_requests: 1, web_search_requests: 0 },
} as unknown as Anthropic.Usage;

type FakeEvent = Record<string, unknown>;

/** A fake client whose stream yields `events` then a final message, or throws `error`. */
function fakeClient(opts: {
  events?: FakeEvent[];
  stop?: string;
  error?: unknown;
  content?: unknown[];
}) {
  const params: unknown[] = [];
  const client = {
    messages: {
      stream: (body: unknown) => {
        params.push(body);
        return {
          async *[Symbol.asyncIterator]() {
            for (const e of opts.events ?? []) yield e;
            if (opts.error) throw opts.error;
          },
          finalMessage: async () => ({
            stop_reason: opts.stop ?? "end_turn",
            usage,
            content: opts.content ?? [],
          }),
        };
      },
    },
  } as unknown as Pick<Anthropic, "messages">;
  return { client, params };
}

const text = (t: string) => ({
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: t },
});

describe("ClaudeChatModel", () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => logs.push(line));
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAStream_WhenATurnRuns_ThenTextAndFetchesStreamAndUsageReturns", async () => {
    const fake = fakeClient({
      events: [
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "web_fetch_tool_result",
            content: { type: "web_fetch_result", url: "https://example.com/" },
          },
        },
        {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "web_fetch_tool_result",
            content: { type: "web_fetch_tool_result_error", error_code: "url_not_allowed" },
          },
        },
        text("Hel"),
        text("lo"),
      ],
    });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    const events: ChatEvent[] = [];
    const result = await model.turn(request, (e) => events.push(e));

    expect(events).toEqual([
      { type: "fetch", url: "https://example.com/", ok: true },
      { type: "fetch", url: "", ok: false },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
    expect(result).toEqual({
      outcome: "ok",
      text: "Hello",
      stop: "end",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheWriteTokens: 7,
        fetches: 1,
      },
      toolInput: null,
    });
    expect(fake.params[0]).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 2_000,
      tools: [
        {
          type: "web_fetch_20260209",
          name: "web_fetch",
          allowed_domains: ["example.com"],
          max_uses: 3,
          max_content_tokens: 20_000,
        },
      ],
    });
  });

  it("GivenAnEffort_WhenATurnRuns_ThenItIsSentAsOutputConfigOnlyWhenSet", async () => {
    const fake = fakeClient({ events: [text("Hi")] });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    await model.turn({ ...request, effort: "low" }, () => {});
    await model.turn(request, () => {});
    expect(fake.params[0]).toMatchObject({ output_config: { effort: "low" } });
    expect(fake.params[1]).not.toHaveProperty("output_config");
  });

  it("GivenAnOutputTool_WhenTheModelCallsIt_ThenItsInputReturnsUnrun", async () => {
    const fake = fakeClient({
      events: [text("Updated.")],
      stop: "tool_use",
      content: [
        { type: "text", text: "Updated." },
        { type: "tool_use", id: "t1", name: "other", input: { no: 1 } },
        { type: "tool_use", id: "t2", name: "propose_draft", input: { idea: "x" } },
      ],
    });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    const outputTool = {
      name: "propose_draft",
      description: "Hand back the draft.",
      inputSchema: { type: "object", properties: { idea: { type: "string" } } },
    };
    const result = await model.turn({ ...request, fetchHosts: [], outputTool }, () => {});
    expect(result).toMatchObject({ outcome: "ok", stop: "end", toolInput: { idea: "x" } });
    expect(fake.params[0]).toMatchObject({
      tools: [
        {
          name: "propose_draft",
          description: "Hand back the draft.",
          input_schema: outputTool.inputSchema,
        },
      ],
    });
  });

  it("GivenNoHosts_WhenATurnRuns_ThenNoToolIsSent", async () => {
    const fake = fakeClient({ events: [text("ok")] });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    await model.turn({ ...request, fetchHosts: [], maxFetches: 0 }, () => {});
    expect(fake.params[0]).not.toHaveProperty("tools");
  });

  it.each([
    ["pause_turn", "paused"],
    ["refusal", "refused"],
    ["max_tokens", "max_tokens"],
  ])("GivenStopReason%s_WhenATurnRuns_ThenStop%s", async (stop, expected) => {
    const fake = fakeClient({ events: [text("x")], stop });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    expect(await model.turn(request, () => {})).toMatchObject({ outcome: "ok", stop: expected });
  });

  it.each([[null], [""], ["  "]])("GivenKey%j_WhenATurnRuns_ThenOff", async (key) => {
    const client = vi.fn();
    const model = new ClaudeChatModel({ readKey: async () => key, client });
    expect(await model.turn(request, () => {})).toEqual({ outcome: "off" });
    expect(client).not.toHaveBeenCalled();
  });

  it("GivenAnUnreadableKey_WhenATurnRuns_ThenErrorAndNothingIsSent", async () => {
    const client = vi.fn();
    const model = new ClaudeChatModel({
      readKey: async () => {
        throw new Error("denied");
      },
      client,
    });
    expect(await model.turn(request, () => {})).toMatchObject({
      outcome: "error",
      status: null,
      billed: false,
    });
    expect(client).not.toHaveBeenCalled();
  });

  it("GivenABadRequest_WhenATurnRuns_ThenErrorAndTheKeyIsNotRead", async () => {
    const readKey = vi.fn(async () => "k");
    const model = new ClaudeChatModel({ readKey });
    expect(await model.turn({ ...request, messages: [] }, () => {})).toMatchObject({
      outcome: "error",
    });
    expect(readKey).not.toHaveBeenCalled();
  });

  it("GivenAnApiError_WhenATurnRuns_ThenErrorWithStatusAndUnknownUsage_AndNothingSecretIsLogged", async () => {
    const error = new Anthropic.APIError(
      529,
      { error: "overloaded secret notes" },
      "overloaded",
      undefined,
    );
    const fake = fakeClient({ events: [text("partial")], error });
    const model = new ClaudeChatModel({ readKey: async () => "sk-key", client: () => fake.client });
    expect(await model.turn(request, () => {})).toEqual({
      outcome: "error",
      status: 529,
      reason: "the Claude API answered 529",
      usage: null,
      billed: true,
    });
    const all = logs.join("\n");
    expect(all).not.toContain("sk-key");
    expect(all).not.toContain("secret notes");
    expect(all).not.toContain("partial");
  });

  it("GivenARejectionBeforeAnyOutput_WhenATurnRuns_ThenNotBilled", async () => {
    const error = new Anthropic.APIError(401, { error: "bad key" }, "unauthorized", undefined);
    const fake = fakeClient({ error });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    expect(await model.turn(request, () => {})).toMatchObject({
      outcome: "error",
      status: 401,
      billed: false,
    });
  });

  it("GivenARejectionAfterOutputStarted_WhenATurnRuns_ThenBilled", async () => {
    const error = new Anthropic.APIError(400, { error: "x" }, "bad", undefined);
    const fake = fakeClient({ events: [text("partial")], error });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    expect(await model.turn(request, () => {})).toMatchObject({ billed: true });
  });

  const denied = async (): Promise<string | null> => {
    throw new Error("denied");
  };
  it.each<[string, () => Promise<string | null>, boolean]>([
    ["a key", async () => "k", true],
    ["a blank key", async () => " ", false],
    ["no key", async () => null, false],
    ["an unreadable key", denied, false],
  ])("GivenAvailableIsAskedWith%s_Then%s", async (_, readKey, expected) => {
    const model = new ClaudeChatModel({ readKey });
    expect(await model.available()).toBe(expected);
  });

  it("GivenANetworkFailure_WhenATurnRuns_ThenError", async () => {
    const fake = fakeClient({ error: new Error("socket hang up") });
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    expect(await model.turn(request, () => {})).toMatchObject({
      outcome: "error",
      status: null,
      reason: "the Claude API call failed",
    });
  });
});

/** AI-648: a fake client that answers each request with the next round, recording every body. */
function roundsClient(
  rounds: { text?: string; uses?: { name: string; input: unknown }[]; stop?: string }[],
) {
  const params: Record<string, unknown>[] = [];
  const client = {
    messages: {
      stream: (body: Record<string, unknown>) => {
        // The adapter keeps one `messages` array across rounds: record a copy.
        params.push(structuredClone(body));
        const round = rounds[Math.min(params.length - 1, rounds.length - 1)]!;
        return {
          async *[Symbol.asyncIterator]() {
            if (round.text) yield text(round.text);
          },
          finalMessage: async () => ({
            stop_reason: round.stop ?? (round.uses?.length ? "tool_use" : "end_turn"),
            usage: { input_tokens: 100, output_tokens: 10 },
            content: [
              ...(round.text ? [{ type: "text", text: round.text }] : []),
              ...(round.uses ?? []).map((u, i) => ({
                type: "tool_use",
                id: `use${params.length}-${i}`,
                name: u.name,
                input: u.input,
              })),
            ],
          }),
        };
      },
    },
  } as unknown as Pick<Anthropic, "messages">;
  return { client, params };
}

describe("ClaudeChatModel read tools (AI-648)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const tools = (
    out: (name: string, input: unknown) => string,
  ): ChatReadTools & { ran: unknown[] } => {
    const ran: unknown[] = [];
    return {
      ran,
      tools: [
        { name: "status", description: "A ticket's status.", inputSchema: { type: "object" } },
      ],
      call: async (name, input) => {
        ran.push(input);
        return { text: out(name, input), isError: false };
      },
    };
  };
  const reading = (read: ChatReadTools): ChatTurnRequest => ({
    ...request,
    fetchHosts: [],
    maxFetches: 0,
    readTools: read,
    maxToolCalls: CHAT_LIMITS.maxToolCalls,
  });
  type Body = {
    messages: { role: string; content: unknown }[];
    tools?: { name: string }[];
    tool_choice?: unknown;
    max_tokens: number;
  };

  it("GivenTheModelCallsAReadTool_WhenATurnRuns_ThenTheServerRunsItAndSendsTheOutputBackAsAToolResult", async () => {
    const read = tools(() => '{"stage":"ready"}');
    const fake = roundsClient([
      { text: "Let me look.", uses: [{ name: "status", input: { ticket: "AI-1" } }] },
      { text: "It is ready." },
    ]);
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    const events: ChatEvent[] = [];
    const result = await model.turn(reading(read), (e) => events.push(e));
    expect(read.ran).toEqual([{ ticket: "AI-1" }]);
    expect(result).toMatchObject({
      outcome: "ok",
      text: "Let me look.\n\nIt is ready.",
      stop: "end",
      // Both requests' usage.
      usage: { inputTokens: 200, outputTokens: 20 },
    });
    const [first, second] = fake.params as unknown as Body[];
    expect(first!.tools!.map((t) => t.name)).toEqual(["status"]);
    expect(first!.tool_choice).toBeUndefined();
    // The whole turn stays under the one output cap.
    expect(second!.max_tokens).toBe(request.maxOutputTokens - 10);
    expect(second!.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "use1-0", content: '{"stage":"ready"}' }],
    });
  });

  it("GivenTheModelKeepsCalling_WhenATurnReaches8Calls_ThenToolsStopAndTheModelMustAnswer", async () => {
    const read = tools(() => "ok");
    const fake = roundsClient([
      {
        uses: [
          { name: "status", input: {} },
          { name: "status", input: {} },
          { name: "status", input: {} },
        ],
      },
      {
        uses: [
          { name: "status", input: {} },
          { name: "status", input: {} },
          { name: "status", input: {} },
        ],
      },
      // Two run, the third is answered "not run": the cap is 8.
      {
        uses: [
          { name: "status", input: {} },
          { name: "status", input: {} },
          { name: "status", input: {} },
        ],
      },
      { text: "Done." },
    ]);
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    const result = await model.turn(reading(read), () => {});
    expect(read.ran).toHaveLength(8);
    expect(fake.params).toHaveLength(4);
    const bodies = fake.params as unknown as Body[];
    expect(bodies[3]!.tool_choice).toEqual({ type: "none" });
    const last = bodies[3]!.messages.at(-1)!.content as { content: string; is_error?: boolean }[];
    expect(last[2]).toMatchObject({ is_error: true, content: expect.stringContaining("Not run") });
    expect(result).toMatchObject({ outcome: "ok", text: "Done.", stop: "end" });
  });

  it("GivenLargeOutput_WhenATurnReaches40000Characters_ThenItIsCutAndToolsStop", async () => {
    const read = tools(() => "é".repeat(15_000));
    const fake = roundsClient([
      { uses: [{ name: "status", input: {} }] },
      { uses: [{ name: "status", input: {} }] },
      { text: "Done." },
    ]);
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    await model.turn(reading(read), () => {});
    const bodies = fake.params as unknown as Body[];
    const results = bodies[2]!.messages
      .filter((m) => m.role === "user" && Array.isArray(m.content))
      .map((m) => (m.content as { content: string }[])[0]!.content);
    // 30,000 bytes, then the 10,000 left: 40,000 bytes, so at most 40,000 characters.
    expect(results.map((r) => new TextEncoder().encode(r).length)).toEqual([30_000, 10_000]);
    expect(bodies[2]!.tool_choice).toEqual({ type: "none" });
  });

  it("GivenAReadToolCallWhenTheOutputCapIsSpent_ThenTheTurnEndsAtTheCap", async () => {
    const read = tools(() => "ok");
    const fake = roundsClient([{ uses: [{ name: "status", input: {} }] }]);
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    const result = await model.turn({ ...reading(read), maxOutputTokens: 10 }, () => {});
    expect(read.ran).toHaveLength(0);
    expect(result).toMatchObject({ outcome: "ok", stop: "max_tokens" });
  });

  it("GivenAReadThatNeverAnswers_WhenTheDeadlinePasses_ThenTheTurnFailsAsTimedOut", async () => {
    vi.useFakeTimers();
    try {
      const read: ChatReadTools = {
        tools: [{ name: "status", description: "A ticket's status.", inputSchema: {} }],
        call: () => new Promise(() => {}),
      };
      const fake = roundsClient([{ uses: [{ name: "status", input: {} }] }]);
      const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
      const pending = model.turn(reading(read), () => {});
      await vi.advanceTimersByTimeAsync(CHAT_LIMITS.timeoutMs + 1);
      expect(await pending).toMatchObject({
        outcome: "error",
        reason: "the turn timed out",
        billed: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenNoCallsAllowed_ThenNoReadToolIsOffered", async () => {
    const read = tools(() => "ok");
    const fake = roundsClient([{ text: "Hi." }]);
    const model = new ClaudeChatModel({ readKey: async () => "k", client: () => fake.client });
    await model.turn({ ...reading(read), maxToolCalls: 0 }, () => {});
    expect((fake.params[0] as unknown as Body).tools).toBeUndefined();
  });
});

describe("chatUsageOf", () => {
  it("GivenNoUsage_ThenNull", () => {
    expect(chatUsageOf(null)).toBeNull();
  });

  it("GivenNoCacheOrToolCounts_ThenZero", () => {
    expect(
      chatUsageOf({ input_tokens: 1, output_tokens: 2 } as unknown as Anthropic.Usage),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      fetches: 0,
    });
  });
});

// AI-461: the port's shared suite, on the same fake SDK client.
chatModelContract("Claude API against a fake SDK client", async (answer) => {
  let delivered = 0;
  const client = {
    messages: {
      stream: () => {
        delivered += 1;
        return {
          async *[Symbol.asyncIterator]() {
            if (!answer) return;
            if ("status" in answer) {
              throw new Anthropic.APIError(answer.status, undefined, "no", new Headers());
            }
            for (const chunk of answer.chunks) yield text(chunk);
          },
          finalMessage: async () => {
            const a = answer as Extract<typeof answer, { chunks: string[] }>;
            return {
              stop_reason: a.stop === "max_tokens" ? "max_tokens" : "end_turn",
              usage: a.usage && {
                input_tokens: a.usage.inputTokens,
                output_tokens: a.usage.outputTokens,
                cache_read_input_tokens: a.usage.cacheReadTokens,
                cache_creation_input_tokens: a.usage.cacheWriteTokens,
              },
              content:
                a.toolInput === undefined
                  ? []
                  : [{ type: "tool_use", id: "t", name: "propose_draft", input: a.toolInput }],
            };
          },
        };
      },
    },
  } as unknown as Pick<Anthropic, "messages">;
  const model = new ClaudeChatModel({
    readKey: async () => (answer ? "k" : null),
    client: () => client,
  });
  return { model, delivered: () => delivered };
});
