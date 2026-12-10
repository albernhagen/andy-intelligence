import type { ChatEvent, ChatTurnRequest } from "@andy/contracts";
import { chatModelContract } from "@andy/contracts/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENROUTER_URL } from "./openrouter";
import { OPENROUTER_CHAT_MAX_STREAM_BYTES, OpenRouterChatModel } from "./openrouter-chat";

/** AI-650: the OpenRouter chat adapter against a fake `fetch`; nothing reaches the network. */

const request: ChatTurnRequest = {
  model: "openai/gpt-5",
  system: "You help Andy decide.",
  messages: [{ role: "user", content: "Why did it fail?" }],
  maxOutputTokens: 500,
  fetchHosts: ["example.com"],
  maxFetches: 2,
};

/** A streamed response from server-sent event lines. */
function sse(lines: string[], status = 200): Response {
  const body = lines.map((l) => `${l}\n\n`).join("");
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}
const data = (chunk: object) => `data: ${JSON.stringify(chunk)}`;
const delta = (d: object, finish: string | null = null) =>
  data({ choices: [{ delta: d, finish_reason: finish }] });

function harness(response: () => Response | Promise<Response>, key: string | null = "k") {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());
  const model = new OpenRouterChatModel({
    readKey: async () => key,
    fetch,
  });
  const events: ChatEvent[] = [];
  const turn = (r: ChatTurnRequest = request) => model.turn(r, (e) => events.push(e));
  return { model, fetch, events, turn };
}

describe("OpenRouterChatModel", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenATurn_WhenItRuns_ThenOneStreamedCompletionWithTheKeyAndNoFetchTool", async () => {
    const h = harness(() => sse([delta({ content: "ok" }, "stop"), "data: [DONE]"]));
    await h.turn({ ...request, effort: "high" });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetch.mock.calls[0]!;
    expect(url).toBe(OPENROUTER_URL);
    expect(init?.headers).toMatchObject({ Authorization: "Bearer k" });
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      model: "openai/gpt-5",
      max_tokens: 500,
      stream: true,
      usage: { include: true },
      messages: [
        { role: "system", content: "You help Andy decide." },
        { role: "user", content: "Why did it fail?" },
      ],
    });
  });

  it("GivenAStreamWithCommentsUsageAndCachedTokens_WhenItRuns_ThenTextStreamsAndUsageIsSplit", async () => {
    const h = harness(() =>
      sse([
        ": OPENROUTER PROCESSING",
        delta({ role: "assistant", content: "Hel" }),
        delta({ content: "lo" }),
        delta({}, "length"),
        data({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 7,
            prompt_tokens_details: { cached_tokens: 30 },
          },
        }),
        "data: [DONE]",
      ]),
    );
    expect(await h.turn()).toEqual({
      outcome: "ok",
      text: "Hello",
      stop: "max_tokens",
      usage: {
        inputTokens: 70,
        outputTokens: 7,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
        fetches: 0,
      },
      toolInput: null,
    });
    expect(h.events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
  });

  it("GivenAnOutputTool_WhenTheModelCallsIt_ThenItGoesOutAsAFunctionAndItsArgumentsReturn", async () => {
    const outputTool = {
      name: "propose_action",
      description: "Proposes one action.",
      inputSchema: { type: "object" },
    };
    const h = harness(() =>
      sse([
        delta({
          tool_calls: [{ index: 0, function: { name: "propose_action", arguments: '{"a' } }],
        }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '":1}' } }] }),
        delta({ tool_calls: [{ index: 1, function: { arguments: '{"b":2}' } }] }, "tool_calls"),
      ]),
    );
    const result = await h.turn({ ...request, outputTool });
    expect(result).toMatchObject({ outcome: "ok", stop: "end", toolInput: { a: 1 } });
    const body = JSON.parse(h.fetch.mock.calls[0]![1]?.body as string) as { tools: unknown };
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "propose_action",
          description: "Proposes one action.",
          parameters: { type: "object" },
        },
      },
    ]);
  });

  it("GivenToolArgumentsThatDoNotParse_WhenItRuns_ThenToolInputIsNull", async () => {
    const outputTool = { name: "propose_action", description: "d", inputSchema: {} };
    const h = harness(() => sse([delta({ tool_calls: [{ function: { arguments: "{oops" } }] })]));
    expect(await h.turn({ ...request, outputTool })).toMatchObject({
      outcome: "ok",
      toolInput: null,
    });
  });

  it("GivenAnErrorInsideTheStream_WhenItRuns_ThenABilledError", async () => {
    const h = harness(() => sse([delta({ content: "Half" }), data({ error: { code: 502 } })]));
    expect(await h.turn()).toEqual({
      outcome: "error",
      status: 200,
      reason: "OpenRouter reported an error in the stream",
      usage: null,
      billed: true,
    });
  });

  it("GivenAnUnreadableEvent_WhenItRuns_ThenABilledError", async () => {
    const h = harness(() => sse(["data: {not json"]));
    expect(await h.turn()).toMatchObject({
      outcome: "error",
      reason: "an unreadable OpenRouter stream",
      billed: true,
    });
  });

  it("GivenAStreamPastTheCap_WhenItRuns_ThenABilledErrorAndTheRestIsNotRead", async () => {
    const big = delta({ content: "x".repeat(OPENROUTER_CHAT_MAX_STREAM_BYTES) });
    const h = harness(() => sse([big]));
    expect(await h.turn()).toMatchObject({
      outcome: "error",
      reason: "the OpenRouter stream was too large",
      billed: true,
    });
  });

  it.each([
    [500, true],
    [400, false],
    [408, true],
  ])("GivenTheProviderAnswers%i_WhenItRuns_ThenAnErrorBilled%s", async (status, billed) => {
    const h = harness(() => new Response('{"error":"echo of the request"}', { status }));
    const result = await h.turn();
    expect(result).toEqual({
      outcome: "error",
      status,
      reason: `OpenRouter answered ${status}`,
      usage: null,
      billed,
    });
    // The error body never reaches the logs.
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain("echo");
  });

  it("GivenTheNetworkFails_WhenItRuns_ThenABilledErrorWithoutTheMessage", async () => {
    const h = harness(() => {
      throw new Error("secret detail");
    });
    expect(await h.turn()).toEqual({
      outcome: "error",
      status: null,
      reason: "the OpenRouter call failed",
      usage: null,
      billed: true,
    });
  });

  it("GivenAnUnreadableKey_WhenItRuns_ThenAnUnbilledErrorAndUnavailable", async () => {
    const fetch = vi.fn();
    const model = new OpenRouterChatModel({
      readKey: async () => {
        throw new Error("denied");
      },
      fetch,
    });
    expect(await model.available()).toBe(false);
    expect(await model.turn(request, () => {})).toMatchObject({ outcome: "error", billed: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("GivenABlankKey_WhenItRuns_ThenOff", async () => {
    const h = harness(() => sse([]), "  ");
    expect(await h.model.available()).toBe(false);
    expect(await h.turn()).toEqual({ outcome: "off" });
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

// The port's shared suite, on a fake `fetch` that streams the answer.
chatModelContract("OpenRouter against a fake fetch", async (answer) => {
  let delivered = 0;
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    delivered += 1;
    if (!answer) throw new Error("no answer");
    if ("status" in answer) return new Response("", { status: answer.status });
    const body = JSON.parse(init?.body as string) as { tools?: unknown[] };
    const lines = answer.chunks.map((c) => delta({ content: c }));
    if (answer.toolInput !== undefined && body.tools) {
      lines.push(
        delta({
          tool_calls: [{ index: 0, function: { arguments: JSON.stringify(answer.toolInput) } }],
        }),
      );
    }
    lines.push(delta({}, answer.stop === "max_tokens" ? "length" : "stop"));
    if (answer.usage) {
      const u = answer.usage;
      lines.push(
        data({
          choices: [],
          usage: {
            prompt_tokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens,
            completion_tokens: u.outputTokens,
            prompt_tokens_details: {
              cached_tokens: u.cacheReadTokens,
              cache_write_tokens: u.cacheWriteTokens,
            },
          },
        }),
      );
    }
    lines.push("data: [DONE]");
    return sse(lines);
  };
  const model = new OpenRouterChatModel({
    readKey: async () => (answer ? "k" : null),
    fetch,
  });
  return { model, delivered: () => delivered };
});
