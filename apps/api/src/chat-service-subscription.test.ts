import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemorySpendLedger,
  type ChatEvent,
  type ChatModel,
  type Run,
} from "@andy/contracts";
import { NO_PRICES, SpendGate, withClaudeApiPrices } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatService, type ChatTurnCall } from "./chat-service";

/**
 * AI-461: chat on the Claude subscription first, the Claude API as fallback. Fake models, ledger
 * and stores only.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const PRICES = withClaudeApiPrices(NO_PRICES);
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

describe("ChatService on the subscription route", () => {
  let runs: InMemoryRunStore;
  let ledger: InMemorySpendLedger;
  let routing: InMemoryRoutingConfigStore;
  let api: InMemoryChatModel;
  let sub: InMemoryChatModel;
  let events: ChatEvent[];

  const service = (subscription: ChatModel | null = sub) =>
    new ChatService(
      runs,
      api,
      new SpendGate(ledger, PRICES, undefined, () => NOW),
      PRICES,
      routing,
      () => NOW,
      subscription,
    );

  const call = (patch: Partial<ChatTurnCall> = {}): ChatTurnCall => ({
    projectId: "web",
    step: "brief-chat",
    system: "You help Andy draft a project brief.",
    messages: [{ role: "user", content: "A tea shop." }],
    fetchHosts: [],
    maxOutputTokens: 4_000,
    maxFetches: 3,
    onEvent: (e) => events.push(e),
    ...patch,
  });

  async function route(opts: { api: boolean; chat?: boolean; subOn?: boolean }) {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-sub": {
            ...DEFAULT_ROUTING.providers["claude-sub"],
            enabled: opts.subOn ?? true,
            ...(opts.chat === undefined ? {} : { chat: opts.chat }),
          },
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: opts.api },
        },
      },
      null,
    );
  }

  const allRuns = (): Promise<Run[]> => runs.listForTicket("web", null as never);
  const runOn = async (provider: string) =>
    (await allRuns()).find((r) => r.route.provider === provider);

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    runs = new InMemoryRunStore();
    ledger = new InMemorySpendLedger();
    routing = new InMemoryRoutingConfigStore(() => NOW);
    api = new InMemoryChatModel({ chunks: ["From ", "the API"], usage });
    sub = new InMemoryChatModel({ chunks: ["From ", "the plan"], usage, toolInput: { t: 1 } });
    events = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatSet_WhenATurnRuns_ThenTheSubscriptionAnswersAndNothingIsReserved", async () => {
    await route({ api: true, chat: true });
    const outputTool = { name: "propose_draft", description: "d", inputSchema: {} };
    const outcome = await service().turn(call({ outputTool }));

    expect(outcome).toMatchObject({
      kind: "done",
      text: "From the plan",
      toolInput: { t: 1 },
      spentMicroUsd: 0,
    });
    expect(events.map((e) => (e.type === "text" ? e.text : ""))).toEqual(["From ", "the plan"]);
    expect(api.calls).toHaveLength(0);
    expect(sub.calls[0]).toMatchObject({
      model: "claude-opus-5-5",
      fetchHosts: [],
      maxFetches: 0,
      outputTool,
    });
    const run = outcome.kind === "done" ? outcome.run : null;
    expect(run).toMatchObject({
      status: "succeeded",
      route: { harness: "direct", provider: "claude-sub", model: "claude-opus-5-5" },
      usage: { inputTokens: 1_000, outputTokens: 200 },
      costIsEstimate: true,
    });
    // An estimate at the Claude API's list price; nothing in the ledger.
    expect(run?.costUsd).toBeCloseTo(0.008, 6);
    expect(await ledger.get(run!.id)).toBeNull();
  });

  it("GivenASubscriptionTurnEndsOnItsOutputCap_WhenItRuns_ThenTheRunIsMarkedStoppedAtCap", async () => {
    await route({ api: true, chat: true });
    const answer = sub.answer;
    sub.answer = { ...answer, stop: "max_tokens" };
    const capped = await service().turn(call());
    expect(capped).toMatchObject({ kind: "done", stop: "max_tokens" });
    expect(capped.kind === "done" ? capped.run.stoppedAtCap : null).toBe(true);
    expect(api.calls).toHaveLength(0);

    sub.answer = answer;
    const whole = await service().turn(call());
    expect(whole.kind === "done" ? whole.run.stoppedAtCap : null).toBe(false);
  });

  it("GivenChatUnset_WhenATurnRuns_ThenOnlyTheClaudeApiAsBefore", async () => {
    await route({ api: true });
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({ kind: "done", text: "From the API", spentMicroUsd: 8_000 });
    expect(sub.calls).toHaveLength(0);
  });

  it("GivenNoTokenOrNoAdapter_WhenATurnRuns_ThenTheClaudeApiRunsItWithNoSubscriptionRun", async () => {
    await route({ api: true, chat: true });
    sub.enabled = false;
    expect(await service().turn(call())).toMatchObject({ kind: "done", text: "From the API" });
    expect(await service(null).turn(call())).toMatchObject({ kind: "done", text: "From the API" });
    expect((await allRuns()).map((r) => r.route.provider)).toEqual(["claude-api", "claude-api"]);
  });

  it("GivenATurnThatNamesHosts_WhenTheClaudeApiIsOn_ThenItRunsThere", async () => {
    await route({ api: true, chat: true });
    const outcome = await service().turn(call({ fetchHosts: ["example.com"] }));
    expect(outcome).toMatchObject({ kind: "done", text: "From the API" });
    expect(sub.calls).toHaveLength(0);
    expect(api.calls[0]!.fetchHosts).toEqual(["example.com"]);
  });

  it("GivenTheSubscriptionFailsBeforeAnyText_WhenATurnRuns_ThenTheClaudeApiAnswersInASecondRun", async () => {
    await route({ api: true, chat: true });
    sub.answer = { status: 429, reason: "the Claude subscription answered 429" };
    const outcome = await service().turn(call());

    expect(outcome).toMatchObject({ kind: "done", text: "From the API", spentMicroUsd: 8_000 });
    expect(events.map((e) => (e.type === "text" ? e.text : ""))).toEqual(["From ", "the API"]);
    const [first, second] = [await runOn("claude-sub"), await runOn("claude-api")];
    expect(first).toMatchObject({
      status: "failed",
      route: { provider: "claude-sub" },
      error:
        "the subscription chat turn failed: the Claude subscription answered 429; the Claude API ran it instead",
    });
    expect(second).toMatchObject({ status: "succeeded", route: { provider: "claude-api" } });
    expect(await ledger.get(first!.id)).toBeNull();
  });

  it("GivenTheFailedStatusCannotBeWritten_WhenFallingBack_ThenTheStaleRunDoesNotBlockTheClaudeApi", async () => {
    await route({ api: true, chat: true });
    sub.answer = { status: 429 };
    const update = runs.update.bind(runs);
    vi.spyOn(runs, "update").mockImplementation(async (id, patch, from) => {
      if ((patch as { status?: string }).status === "failed") throw new Error("store down");
      return update(id, patch, from);
    });
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({ kind: "done", text: "From the API" });
    // The subscription run is still marked running: it did not count as ahead of its fallback.
    expect(await runOn("claude-sub")).toMatchObject({ status: "running" });
  });

  it("GivenTheSubscriptionFailsAfterTextStreamed_WhenATurnRuns_ThenItFailsWithNoSecondAnswer", async () => {
    await route({ api: true, chat: true });
    const broken: ChatModel = {
      available: async () => true,
      turn: async (_request, onEvent) => {
        onEvent({ type: "text", text: "Half" });
        return {
          outcome: "error",
          status: null,
          reason: "the turn timed out",
          usage: null,
          billed: false,
        };
      },
    };
    const outcome = await service(broken).turn(call());
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: "the turn timed out",
      spentMicroUsd: 0,
    });
    expect(api.calls).toHaveLength(0);
    expect(await allRuns()).toHaveLength(1);
  });

  it("GivenTheSubscriptionAdapterThrows_WhenATurnRuns_ThenTheRunFailsAndTheClaudeApiAnswers", async () => {
    await route({ api: true, chat: true });
    const thrower: ChatModel = {
      available: async () => true,
      turn: async () => {
        throw new Error("boom");
      },
    };
    expect(await service(thrower).turn(call())).toMatchObject({
      kind: "done",
      text: "From the API",
    });
    expect(await runOn("claude-sub")).toMatchObject({ status: "failed" });
  });

  describe("with the Claude API off", () => {
    beforeEach(() => route({ api: false, chat: true }));

    it("GivenAToken_WhenATurnNamesHosts_ThenTheSubscriptionAnswersWithoutPages", async () => {
      const outcome = await service().turn(call({ fetchHosts: ["example.com"] }));
      expect(outcome).toMatchObject({ kind: "done", text: "From the plan", spentMicroUsd: 0 });
      expect(sub.calls[0]).toMatchObject({ fetchHosts: [], maxFetches: 0 });
      expect(api.calls).toHaveLength(0);
    });

    it("GivenNoToken_WhenATurnIsAsked_ThenOffAndNoRun", async () => {
      sub.enabled = false;
      expect(await service().turn(call())).toEqual({
        kind: "off",
        reason: "the Claude subscription token is not set",
      });
      expect(await service(null).turn(call())).toMatchObject({ kind: "off" });
      expect(await allRuns()).toHaveLength(0);
    });

    it("GivenTheSubscriptionFails_WhenATurnRuns_ThenItFailsWithNothingToFallBackTo", async () => {
      sub.answer = { status: 429 };
      expect(await service().turn(call())).toMatchObject({ kind: "failed", spentMicroUsd: 0 });
      const thrower: ChatModel = {
        available: async () => true,
        turn: async () => {
          throw new Error("boom");
        },
      };
      expect(await service(thrower).turn(call())).toMatchObject({
        kind: "failed",
        reason: "the chat turn broke: boom",
      });
    });
  });

  it("GivenARunStillInFlight_WhenASubscriptionTurnIsAsked_ThenRefusedAsBusy", async () => {
    await route({ api: true, chat: true });
    let release = () => {};
    const slow: ChatModel = {
      available: async () => true,
      turn: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ outcome: "ok", text: "ok", stop: "end", usage: null, toolInput: null });
        }),
    };
    const first = service(slow).turn(call());
    await vi.waitFor(async () => expect(await runs.listActive("web")).toHaveLength(1));
    await expect(service().turn(call())).rejects.toMatchObject({ code: "run_limit" });
    release();
    expect(await first).toMatchObject({ kind: "done", text: "ok" });
    // No usage reported: no cost estimate.
    expect((await allRuns())[0]).toMatchObject({ costUsd: null, usage: null });
  });

  describe("status", () => {
    it("GivenEitherCredential_ThenOn", async () => {
      await route({ api: true, chat: true });
      expect(await service().status("web", "brief-chat")).toEqual({ on: true });
      sub.enabled = false;
      expect(await service().status("web", "brief-chat")).toEqual({ on: true });
      sub.enabled = true;
      api.enabled = false;
      expect(await service().status("web", "brief-chat")).toEqual({ on: true });
    });

    it("GivenNoCredentialAtAll_ThenOffNamingTheApiKeyWhenThatRouteExists", async () => {
      await route({ api: true, chat: true });
      sub.enabled = false;
      api.enabled = false;
      expect(await service().status("web", "brief-chat")).toEqual({
        on: false,
        reason: "the Claude API key is not set",
      });
    });

    it("GivenOnlyTheSubscriptionRouteAndNoToken_ThenOffNamingTheToken", async () => {
      await route({ api: false, chat: true });
      sub.enabled = false;
      expect(await service().status("web", "brief-chat")).toEqual({
        on: false,
        reason: "the Claude subscription token is not set",
      });
    });
  });
});
