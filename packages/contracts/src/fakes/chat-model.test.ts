import { describe, expect, it } from "vitest";
import {
  CACHE_WRITE_FACTOR,
  CHAT_LIMITS,
  chatErrorBilled,
  chatInputTokenBound,
  chatRequestRefusal,
  type ChatEvent,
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
