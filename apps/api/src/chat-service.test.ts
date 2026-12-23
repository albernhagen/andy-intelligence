import {
  CHAT_LIMITS,
  DEFAULT_ROUTING,
  DEFAULT_SPEND_CAPS,
  InMemoryChatModel,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemorySpendLedger,
  chatInputTokenBound,
  type ChatEvent,
  type ChatTurnRequest,
} from "@andy/contracts";
import {
  CLAUDE_API_PRICES,
  DomainError,
  NO_PRICES,
  SpendGate,
  reserveFor,
  withClaudeApiPrices,
  type SpendPrices,
} from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  affordableTurn,
  ChatService,
  CHAT_MIN_OUTPUT_TOKENS,
  type ChatTurnCall,
} from "./chat-service";

/** AI-423: Claude chat gateway behind the spend caps. Fake model, ledger and stores only. */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const PRICES = withClaudeApiPrices(NO_PRICES);
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 1,
};

describe("ChatService", () => {
  let runs: InMemoryRunStore;
  let ledger: InMemorySpendLedger;
  let routing: InMemoryRoutingConfigStore;
  let model: InMemoryChatModel;
  let events: ChatEvent[];

  const service = (prices: SpendPrices = PRICES) =>
    new ChatService(
      runs,
      model,
      new SpendGate(ledger, prices, undefined, () => NOW),
      prices,
      routing,
      () => NOW,
    );

  const call = (patch: Partial<ChatTurnCall> = {}): ChatTurnCall => ({
    projectId: "web",
    step: "plan-chat",
    system: "You help Andy draft a project brief.",
    messages: [{ role: "user", content: "Read https://example.com and summarize it." }],
    fetchHosts: ["example.com"],
    maxOutputTokens: 4_000,
    maxFetches: 3,
    onEvent: (e) => events.push(e),
    ...patch,
  });

  async function claudeApiOn(tier?: "fast") {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
        },
        groups: tier ? { ...DEFAULT_ROUTING.groups, planning: tier } : DEFAULT_ROUTING.groups,
      },
      null,
    );
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    runs = new InMemoryRunStore();
    ledger = new InMemorySpendLedger();
    routing = new InMemoryRoutingConfigStore(() => NOW);
    model = new InMemoryChatModel({
      chunks: ["Hel", "lo"],
      usage,
      fetched: ["https://example.com/"],
    });
    events = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenTheClaudeApiProviderOff_WhenATurnIsAsked_ThenOffAndNothingRunsOrIsReserved", async () => {
    const outcome = await service().turn(call());
    expect(outcome).toEqual({
      kind: "off",
      reason: "the Claude API provider is off in this project's model settings",
    });
    expect(model.calls).toHaveLength(0);
    expect(await runs.listForTicket("web", null as never)).toHaveLength(0);
  });

  it("GivenChatOn_WhenATurnRuns_ThenItStreamsAndSettlesAtTheUsage", async () => {
    await claudeApiOn();
    const outcome = await service().turn(call());

    expect(outcome).toMatchObject({ kind: "done", text: "Hello", stop: "end" });
    expect(events).toEqual([
      { type: "fetch", url: "https://example.com/", ok: true },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
    const sent = model.calls[0]!;
    expect(sent.model).toBe("claude-opus-5-5");
    expect(sent.fetchHosts).toEqual(["example.com"]);
    expect(sent.maxFetches).toBe(3);
    expect(sent.maxOutputTokens).toBe(4_000);

    const run = outcome.kind === "done" ? outcome.run : null;
    expect(run).toMatchObject({
      step: "plan-chat",
      ticketId: null,
      status: "succeeded",
      route: { harness: "direct", provider: "claude-api", model: "claude-opus-5-5" },
      usage: { inputTokens: 1_000, outputTokens: 200, turns: 1 },
    });
    // $4/M in, $20/M out: 1,000 × 4 + 200 × 20 = 8,000 micro-USD.
    expect(run?.costUsd).toBeCloseTo(0.008, 6);
    const entry = await ledger.get(run!.id);
    expect(entry).toMatchObject({ state: "settled", settledMicroUsd: 8_000 });
    expect(outcome).toMatchObject({ spentMicroUsd: 8_000, toolInput: null });
  });

  it("GivenATurnEndsOnItsOutputCap_WhenItRuns_ThenTheRunIsMarkedStoppedAtCap", async () => {
    await claudeApiOn();
    model.answer = { chunks: ["cut"], usage, stop: "max_tokens" };
    const capped = await service().turn(call());
    expect(capped).toMatchObject({ kind: "done", stop: "max_tokens" });
    expect(capped.kind === "done" ? capped.run.stoppedAtCap : null).toBe(true);

    model.answer = { chunks: ["whole"], usage };
    const whole = await service().turn(call());
    expect(whole.kind === "done" ? whole.run.stoppedAtCap : null).toBe(false);
  });

  it("GivenTheStepOnFast_WhenATurnRuns_ThenSonnet", async () => {
    await claudeApiOn("fast");
    await service().turn(call());
    expect(model.calls[0]!.model).toBe("claude-sonnet-5-5");
  });

  it("GivenNoHosts_WhenATurnRuns_ThenNoFetches", async () => {
    await claudeApiOn();
    await service().turn(call({ fetchHosts: [] }));
    expect(model.calls[0]).toMatchObject({ fetchHosts: [], maxFetches: 0 });
  });

  it("GivenNoKey_WhenATurnRuns_ThenTheRunFailsAndTheReservationIsReleased", async () => {
    await claudeApiOn();
    model.enabled = false;
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: "no paid call: the Claude API key is not set",
    });
    const run = outcome.kind === "failed" ? outcome.run : null;
    expect(await ledger.get(run!.id)).toMatchObject({ state: "released" });
  });

  it("GivenAProviderError_WhenATurnRuns_ThenTheRunFailsAndKeepsTheFullReservation", async () => {
    await claudeApiOn();
    model.answer = { status: 529 };
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({ kind: "failed" });
    const run = outcome.kind === "failed" ? outcome.run : null;
    const entry = await ledger.get(run!.id);
    expect(entry?.state).toBe("settled");
    expect(entry?.settledMicroUsd).toBe(entry?.reservedMicroUsd);
    // AI-421: the caller's own cap is charged the turn's worst case.
    expect(outcome).toMatchObject({ spentMicroUsd: entry?.reservedMicroUsd });
  });

  it.each([401, 400, 403])(
    "GivenARejection%i_WhenATurnRuns_ThenTheRunFailsAndTheReservationIsReleased",
    async (status) => {
      await claudeApiOn();
      model.answer = { status };
      const outcome = await service().turn(call());
      expect(outcome).toMatchObject({ kind: "failed", spentMicroUsd: 0 });
      const run = outcome.kind === "failed" ? outcome.run : null;
      expect(await ledger.get(run!.id)).toMatchObject({ state: "released" });
    },
  );

  it("GivenAnUnreadableKey_WhenATurnRuns_ThenTheReservationIsReleased", async () => {
    await claudeApiOn();
    vi.spyOn(model, "turn").mockResolvedValue({
      outcome: "error",
      status: null,
      reason: "the key can't be read",
      usage: null,
      billed: false,
    });
    const outcome = await service().turn(call());
    const run = outcome.kind === "failed" ? outcome.run : null;
    expect(await ledger.get(run!.id)).toMatchObject({ state: "released" });
  });

  it("GivenNoPrice_WhenATurnRuns_ThenItFailsBeforeAnyCall", async () => {
    await claudeApiOn();
    const outcome = await service(NO_PRICES).turn(call());
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(model.calls).toHaveLength(0);
  });

  it("GivenADailyCapAlreadySpent_WhenATurnRuns_ThenRefusedBeforeAnyCall", async () => {
    await claudeApiOn();
    const capped = new ChatService(
      runs,
      model,
      new SpendGate(
        ledger,
        PRICES,
        async () => ({
          global: { ...DEFAULT_SPEND_CAPS, dailyMicroUsd: 1 },
          project: null,
        }),
        () => NOW,
      ),
      PRICES,
      routing,
      () => NOW,
    );
    const outcome = await capped.turn(call());
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(outcome.kind === "failed" && outcome.reason).toMatch(/cap/);
    expect(model.calls).toHaveLength(0);
  });

  it("GivenASmallTurnCeiling_WhenATurnRuns_ThenFetchesAreCutFirst", async () => {
    await claudeApiOn();
    // Enough for the base input and output, not for 20k-token pages at $4/M.
    await service().turn(call({ maxMicroUsd: 120_000 }));
    expect(model.calls[0]!.maxFetches).toBeLessThan(3);
    expect(model.calls[0]!.maxOutputTokens).toBeGreaterThanOrEqual(CHAT_MIN_OUTPUT_TOKENS);
  });

  it("GivenNoSpendLeftForTheConversation_WhenATurnRuns_ThenItFailsBeforeAnyCall", async () => {
    await claudeApiOn();
    const outcome = await service().turn(call({ maxMicroUsd: 0 }));
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(model.calls).toHaveLength(0);
  });

  it("GivenABadRequest_WhenATurnIsAsked_ThenInvalidFieldAndNoRun", async () => {
    await claudeApiOn();
    await expect(service().turn(call({ messages: [] }))).rejects.toBeInstanceOf(DomainError);
    expect(await runs.listForTicket("web", null as never)).toHaveLength(0);
  });

  it("GivenATurnInFlight_WhenAnotherIsAsked_ThenRunLimitAndNoCall", async () => {
    await claudeApiOn();
    let release: () => void = () => {};
    vi.spyOn(model, "turn").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ outcome: "ok", text: "x", stop: "end", usage: null, toolInput: null });
        }),
    );
    const first = service().turn(call());
    await vi.waitFor(() => expect(model.turn).toHaveBeenCalledTimes(1));
    await expect(service().turn(call())).rejects.toMatchObject({ code: "run_limit" });
    release();
    await expect(first).resolves.toMatchObject({ kind: "done" });
  });

  it("GivenTwoTurnsAtOnce_WhenBothRun_ThenExactlyOneReachesTheModel", async () => {
    await claudeApiOn();
    const results = await Promise.allSettled([service().turn(call()), service().turn(call())]);
    expect(model.calls).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected && rejected.reason).toMatchObject({ code: "run_limit" });
  });

  it("GivenTheModelThrows_WhenATurnRuns_ThenTheRunFailsAndKeepsTheReservation", async () => {
    await claudeApiOn();
    vi.spyOn(model, "turn").mockRejectedValue(new Error("boom"));
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({ kind: "failed", reason: "the chat turn broke: boom" });
    const run = outcome.kind === "failed" ? outcome.run : null;
    expect((await ledger.get(run!.id))?.state).toBe("settled");
  });

  it("GivenProjectAIWithGlobalClaudeApiOff_WhenStatusIsAsked_ThenOn", async () => {
    // AI-435: project AI keeps the Claude API on whatever its routing says.
    expect(await service().status("ai", "plan-chat")).toEqual({ on: true });
  });

  it("GivenChatOn_WhenStatusIsAsked_ThenOn", async () => {
    expect(await service().status("web", "plan-chat")).toMatchObject({ on: false });
    await claudeApiOn();
    expect(await service().status("web", "plan-chat")).toEqual({ on: true });
    model.enabled = false;
    expect(await service().status("web", "plan-chat")).toEqual({
      on: false,
      reason: "the Claude API key is not set",
    });
  });
});

describe("affordableTurn", () => {
  const opus = CLAUDE_API_PRICES["claude-opus-5-5"]!;
  const request: ChatTurnRequest = {
    model: "claude-opus-5-5",
    system: "s",
    messages: [{ role: "user", content: "hi" }],
    maxOutputTokens: CHAT_LIMITS.maxOutputTokens,
    fetchHosts: ["example.com"],
    maxFetches: CHAT_LIMITS.maxFetches,
  };

  it("GivenAmpleBudget_ThenEverythingAsked", () => {
    expect(affordableTurn(opus, request, 2_000_000)).toEqual({
      maxFetches: CHAT_LIMITS.maxFetches,
      maxToolCalls: 0,
      maxOutputTokens: CHAT_LIMITS.maxOutputTokens,
    });
  });

  // AI-648: read tool calls grow the worst case; the reservation lowers them first.
  const reading: ChatTurnRequest = {
    ...request,
    fetchHosts: [],
    maxFetches: 0,
    maxOutputTokens: 8_000,
    readTools: {
      tools: [{ name: "status", description: "A ticket's status.", inputSchema: {} }],
      call: async () => ({ text: "", isError: false }),
    },
    maxToolCalls: CHAT_LIMITS.maxToolCalls,
  };

  it("GivenReadToolsAndAmpleBudget_ThenEvery8CallsFitTheReservation", () => {
    const sized = affordableTurn(opus, reading, 10_000_000);
    expect(sized).toEqual({ maxFetches: 0, maxToolCalls: 8, maxOutputTokens: 8_000 });
    // The reservation covers the worst case of all 8 calls.
    const bound = chatInputTokenBound({ ...reading, ...sized! });
    const cost = reserveFor(opus, { kind: "call", inputTokens: bound, maxOutputTokens: 8_000 });
    expect(cost).toBeLessThanOrEqual(10_000_000);
  });

  it("GivenReadToolsAndATightBudget_ThenFewerCallsThenLessOutputThenNoCalls", () => {
    const one = chatInputTokenBound({ ...reading, maxToolCalls: 1 });
    const budget = reserveFor(opus, { kind: "call", inputTokens: one, maxOutputTokens: 8_000 })!;
    expect(affordableTurn(opus, reading, budget)).toEqual({
      maxFetches: 0,
      maxToolCalls: 1,
      maxOutputTokens: 8_000,
    });
    // Under it: the one call stays while the output can shrink, as with fetches.
    const less = affordableTurn(opus, reading, budget - 1);
    expect(less?.maxToolCalls).toBe(1);
    expect(less?.maxOutputTokens).toBeLessThan(8_000);
    const none = chatInputTokenBound({ ...reading, maxToolCalls: 0 });
    const zero = reserveFor(opus, { kind: "call", inputTokens: none, maxOutputTokens: 8_000 })!;
    expect(affordableTurn(opus, reading, zero)).toEqual({
      maxFetches: 0,
      maxToolCalls: 0,
      maxOutputTokens: 8_000,
    });
  });

  it("GivenATightBudget_ThenTheOutputIsSizedDownBeforeFetchesDrop", () => {
    const sized = affordableTurn(opus, { ...request, maxFetches: 0, fetchHosts: [] }, 30_000);
    expect(sized?.maxFetches).toBe(0);
    expect(sized?.maxOutputTokens).toBeGreaterThanOrEqual(CHAT_MIN_OUTPUT_TOKENS);
    expect(sized?.maxOutputTokens).toBeLessThan(CHAT_LIMITS.maxOutputTokens);
  });

  it("GivenTooLittleBudget_ThenNull", () => {
    expect(affordableTurn(opus, request, 1_000)).toBeNull();
  });
});
