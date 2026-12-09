import Anthropic from "@anthropic-ai/sdk";
import type { ChatEvent, ChatTurnRequest } from "@andy/contracts";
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
