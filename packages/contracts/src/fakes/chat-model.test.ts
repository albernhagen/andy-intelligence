import { describe, expect, it } from "vitest";
import {
  CACHE_WRITE_FACTOR,
  CHAT_LIMITS,
  chatErrorBilled,
  chatInputTokenBound,
  chatRequestRefusal,
  cutToUtf8Bytes,
  type ChatEvent,
  type ChatReadTools,
  type ChatTurnRequest,
} from "../ports/chat-model";
import { chatModelContract } from "../testing";
import { InMemoryChatModel } from "./chat-model";

const request: ChatTurnRequest = {
  model: "test-model",
  system: "You help draft a brief.",
  messages: [{ role: "user", content: "Hi" }],
  maxOutputTokens: 100,
  fetchHosts: ["example.com"],
  maxFetches: 2,
};
const usage = {
  inputTokens: 5,
  outputTokens: 3,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 1,
};

describe("InMemoryChatModel", () => {
  it("GivenAnAnswer_WhenATurnRuns_ThenItStreamsFetchesThenTextAndReturnsUsage", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Hel", "lo"],
      usage,
      fetched: ["https://docs.example.com/a", "https://evil.test/b"],
    });
    const events: ChatEvent[] = [];
    const result = await model.turn(request, (e) => events.push(e));
    expect(events).toEqual([
      { type: "fetch", url: "https://docs.example.com/a", ok: true },
      { type: "fetch", url: "https://evil.test/b", ok: false },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
    expect(result).toEqual({ outcome: "ok", text: "Hello", stop: "end", usage, toolInput: null });
    expect(model.calls).toHaveLength(1);
  });

  it("GivenNoKey_WhenATurnRuns_ThenOffAndNothingIsSent", async () => {
    const model = new InMemoryChatModel(undefined, false);
    expect(await model.turn(request, () => {})).toEqual({ outcome: "off" });
    expect(await model.available()).toBe(false);
    expect(model.calls).toHaveLength(0);
  });

  it("GivenAProviderStatus_WhenATurnRuns_ThenErrorWithUnknownUsage", async () => {
    const model = new InMemoryChatModel({ status: 529 });
    expect(await model.turn(request, () => {})).toMatchObject({
      outcome: "error",
      status: 529,
      usage: null,
      billed: true,
    });
  });

  it("GivenABadRequest_WhenATurnRuns_ThenErrorAndNothingIsSent", async () => {
    const model = new InMemoryChatModel();
    const result = await model.turn({ ...request, messages: [] }, () => {});
    expect(result).toMatchObject({ outcome: "error", status: null });
    expect(model.calls).toHaveLength(0);
  });
});

describe("chatRequestRefusal", () => {
  it.each([
    ["no model", { model: " " }],
    ["no system prompt", { system: "" }],
    ["a zero output cap", { maxOutputTokens: 0 }],
    ["an output cap over the limit", { maxOutputTokens: CHAT_LIMITS.maxOutputTokens + 1 }],
    ["no messages", { messages: [] }],
    [
      "an assistant first",
      {
        messages: [
          { role: "assistant", content: "x" },
          { role: "user", content: "y" },
        ],
      },
    ],
    [
      "an assistant last",
      {
        messages: [
          { role: "user", content: "x" },
          { role: "assistant", content: "y" },
        ],
      },
    ],
    ["an empty message", { messages: [{ role: "user", content: " " }] }],
    [
      "too many messages",
      {
        messages: Array.from({ length: CHAT_LIMITS.maxMessages + 1 }, () => ({
          role: "user",
          content: "x",
        })),
      },
    ],
    [
      "too much input",
      { messages: [{ role: "user", content: "x".repeat(CHAT_LIMITS.maxInputChars) }] },
    ],
    ["an IP host", { fetchHosts: ["10.0.0.1"] }],
    ["an internal host", { fetchHosts: ["db.internal"] }],
    [
      "too many hosts",
      {
        fetchHosts: Array.from(
          { length: CHAT_LIMITS.maxFetchHosts + 1 },
          (_, i) => `h${i}.example.com`,
        ),
      },
    ],
    ["too many fetches", { maxFetches: CHAT_LIMITS.maxFetches + 1 }],
    ["negative fetches", { maxFetches: -1 }],
  ] as const)("GivenARequestWith%s_ThenItIsRefused", (_, patch) => {
    expect(chatRequestRefusal({ ...request, ...patch } as ChatTurnRequest)).not.toBeNull();
  });

  it("GivenAValidRequest_ThenNull", () => {
    expect(chatRequestRefusal(request)).toBeNull();
  });
});

describe("chatInputTokenBound", () => {
  it("GivenNoHosts_ThenOneReadOfTheContext", () => {
    const bound = chatInputTokenBound({ ...request, fetchHosts: [], maxFetches: 5 });
    // (system 23 bytes + "Hi" 2 bytes + 16 overhead) × the cache-write premium
    expect(bound).toBe(Math.ceil(41 * CACHE_WRITE_FACTOR));
  });

  it("GivenFetches_ThenEveryFetchRereadsTheGrowingContext", () => {
    const base = 41 + 2_000;
    expect(chatInputTokenBound(request)).toBe(
      Math.ceil((3 * base + CHAT_LIMITS.maxFetchTokens * 3) * CACHE_WRITE_FACTOR),
    );
  });
});

/** AI-648: two read tools whose runner echoes its input, `size` characters long. */
function readTools(size = 10): ChatReadTools & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    tools: [
      { name: "status", description: "A ticket's status.", inputSchema: { type: "object" } },
      { name: "board", description: "A board.", inputSchema: { type: "object" } },
    ],
    call: async (name) => {
      ran.push(name);
      return { text: "x".repeat(size), isError: false };
    },
  };
}

const reading: ChatTurnRequest = {
  ...request,
  fetchHosts: [],
  maxFetches: 0,
  readTools: readTools(),
  maxToolCalls: CHAT_LIMITS.maxToolCalls,
};

describe("read tools (AI-648)", () => {
  it("GivenReads_WhenATurnRuns_ThenEachRunsThroughTheCallerBeforeTheText", async () => {
    const tools = readTools();
    const model = new InMemoryChatModel({
      chunks: ["ok"],
      usage,
      reads: [
        { name: "status", input: { ticket: "AI-1" } },
        { name: "nope", input: {} },
      ],
    });
    const result = await model.turn({ ...reading, readTools: tools }, () => {});
    expect(result).toMatchObject({ outcome: "ok", text: "ok" });
    expect(tools.ran).toEqual(["status"]);
    expect(model.reads).toEqual([
      {
        name: "status",
        input: { ticket: "AI-1" },
        result: { text: "x".repeat(10), isError: false },
      },
      { name: "nope", input: {}, result: null },
    ]);
    // The recorded request keeps the runner (a function can't be cloned).
    expect(model.calls[0]!.readTools!.tools.map((t) => t.name)).toEqual(["status", "board"]);
  });

  it("GivenMoreThan8Calls_WhenATurnRuns_ThenThoseAfterThe8thDontRun", async () => {
    const tools = readTools();
    const model = new InMemoryChatModel({
      chunks: ["ok"],
      usage,
      reads: Array.from({ length: 10 }, () => ({ name: "board", input: {} })),
    });
    await model.turn({ ...reading, readTools: tools }, () => {});
    expect(tools.ran).toHaveLength(8);
    expect(model.reads.filter((r) => r.result === null)).toHaveLength(2);
  });

  it("GivenOutputPast40000Characters_WhenATurnRuns_ThenItIsCutAndLaterCallsDontRun", async () => {
    const tools = readTools(25_000);
    const model = new InMemoryChatModel({
      chunks: ["ok"],
      usage,
      reads: [
        { name: "board", input: {} },
        { name: "board", input: {} },
        { name: "board", input: {} },
      ],
    });
    await model.turn({ ...reading, readTools: tools }, () => {});
    expect(tools.ran).toHaveLength(2);
    const lengths = model.reads.map((r) => r.result?.text.length ?? null);
    expect(lengths).toEqual([25_000, 15_000, null]);
  });

  it("GivenReadToolsAndBadLimits_ThenRefused", () => {
    expect(chatRequestRefusal(reading)).toBeNull();
    expect(chatRequestRefusal({ ...reading, maxToolCalls: 9 })).toBe("maxToolCalls must be 0 to 8");
    expect(chatRequestRefusal({ ...reading, fetchHosts: ["example.com"], maxFetches: 1 })).toBe(
      "read tools and page fetches can't share a turn",
    );
    const twice = {
      ...reading.readTools!,
      tools: [...reading.readTools!.tools, reading.readTools!.tools[0]!],
    };
    expect(chatRequestRefusal({ ...reading, readTools: twice })).toBe("a bad read tool");
    const clash = { name: "status", description: "Hands back.", inputSchema: {} };
    expect(chatRequestRefusal({ ...reading, outputTool: clash })).toBe("a bad read tool");
  });

  it("GivenReadCalls_ThenTheBoundCountsARequestPerCallWithEveryCapsWorth", () => {
    const none = chatInputTokenBound({ ...reading, maxToolCalls: 0 });
    // No calls: no tool definitions either, one read of the context.
    expect(none).toBe(Math.ceil(41 * CACHE_WRITE_FACTOR));
    const defs = reading.readTools!.tools.reduce(
      (n, t) => n + 500 + new TextEncoder().encode(JSON.stringify(t)).length,
      0,
    );
    const base = 41 + defs;
    const k = 2;
    expect(chatInputTokenBound({ ...reading, maxToolCalls: k })).toBe(
      Math.ceil(
        (base +
          k * (base + CHAT_LIMITS.maxToolOutputChars + 2 * request.maxOutputTokens + 100 * k)) *
          CACHE_WRITE_FACTOR,
      ),
    );
  });
});

describe("cutToUtf8Bytes", () => {
  it("GivenMultibyteText_WhenCut_ThenNoCharacterIsSplit", () => {
    expect(cutToUtf8Bytes("abc", 10)).toBe("abc");
    expect(cutToUtf8Bytes("abc", 0)).toBe("");
    // "é" is 2 bytes: 3 bytes keep "aé", 2 keep only "a".
    expect(cutToUtf8Bytes("aéb", 3)).toBe("aé");
    expect(cutToUtf8Bytes("aéb", 2)).toBe("a");
  });
});

describe("chatErrorBilled", () => {
  it.each([
    [null, true],
    [400, false],
    [401, false],
    [403, false],
    [429, false],
    [408, true],
    [409, true],
    [500, true],
    [529, true],
  ])("GivenStatus%s_ThenBilled%s", (status, billed) => {
    expect(chatErrorBilled(status)).toBe(billed);
  });
});

chatModelContract("in-memory", async (answer) => {
  const model = answer ? new InMemoryChatModel(answer) : new InMemoryChatModel(undefined, false);
  return { model, delivered: () => model.calls.length };
});
