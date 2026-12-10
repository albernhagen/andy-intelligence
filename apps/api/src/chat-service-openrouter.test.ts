import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemorySpendLedger,
  type ModelCatalog,
  type Route,
  type Run,
} from "@andy/contracts";
import { DEFAULT_MODEL_CATALOG, NO_PRICES, SpendGate, withClaudeApiPrices } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatService, type ChatTurnCall } from "./chat-service";

/**
 * AI-650: chat on any provider the step tier names. An OpenRouter route listed first runs the
 * turn at its catalog price; a first route with no adapter or no key passes it to the next, and
 * the run says so. Fake models, ledger and stores only.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const OR_MODEL = "openai/gpt-5";
/** The code catalog plus one OpenRouter model at $1 in / $4 out per million tokens. */
const CATALOG: ModelCatalog = {
  ...DEFAULT_MODEL_CATALOG,
  models: {
    ...DEFAULT_MODEL_CATALOG.models,
    [OR_MODEL]: {
      id: OR_MODEL,
      provider: "openrouter",
      price: {
        inputUsdPerMTok: 1,
        outputUsdPerMTok: 4,
        cacheReadUsdPerMTok: 0.1,
        cacheWriteUsdPerMTok: 1.25,
      },
      provisional: false,
      priceFrom: null,
      addedAt: "2026-12-10T00:00:00.000Z",
    },
  },
};
const catalog = async () => CATALOG;
const PRICES = withClaudeApiPrices(NO_PRICES, catalog);
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

describe("ChatService on an OpenRouter route (AI-650)", () => {
  let runs: InMemoryRunStore;
  let ledger: InMemorySpendLedger;
  let routing: InMemoryRoutingConfigStore;
  let api: InMemoryChatModel;
  let openrouter: InMemoryChatModel;

  const service = (adapter: InMemoryChatModel | null = openrouter) =>
    new ChatService(
      runs,
      api,
      new SpendGate(ledger, PRICES, undefined, () => NOW),
      PRICES,
      routing,
      () => NOW,
      null,
      catalog,
      adapter,
    );

  const call = (patch: Partial<ChatTurnCall> = {}): ChatTurnCall => ({
    projectId: "web",
    step: "chat",
    system: "You help Andy decide what to do next.",
    messages: [{ role: "user", content: "Why did the build fail?" }],
    fetchHosts: [],
    maxOutputTokens: 4_000,
    maxFetches: 3,
    onEvent: () => {},
    ...patch,
  });

  async function route(opts: { openrouter: boolean; api: boolean; strong?: Route[] }) {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          openrouter: { ...DEFAULT_ROUTING.providers.openrouter, enabled: opts.openrouter },
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: opts.api },
        },
        tiers: {
          ...DEFAULT_ROUTING.tiers,
          strong: opts.strong ?? [
            { harness: "opencode", provider: "openrouter", model: OR_MODEL },
            { harness: "claude-code", provider: "claude-sub", model: "opus" },
          ],
        },
      },
      null,
    );
  }

  const allRuns = (): Promise<Run[]> => runs.listForTicket("web", null as never);

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    runs = new InMemoryRunStore();
    ledger = new InMemorySpendLedger();
    routing = new InMemoryRoutingConfigStore(() => NOW);
    api = new InMemoryChatModel({ chunks: ["From Claude"], usage });
    openrouter = new InMemoryChatModel({ chunks: ["From ", "OpenRouter"], usage });
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenTheTierListsAUsableOpenRouterRouteFirst_WhenATurnRuns_ThenItAnswersAtItsCatalogPrice", async () => {
    await route({ openrouter: true, api: true });
    const outcome = await service().turn(call({ fetchHosts: ["example.com"] }));

    // 1,000 in at $1 and 200 out at $4 per million tokens: $0.0018.
    expect(outcome).toMatchObject({ kind: "done", text: "From OpenRouter", spentMicroUsd: 1_800 });
    const run = outcome.kind === "done" ? outcome.run : null;
    expect(run).toMatchObject({
      status: "succeeded",
      route: { harness: "direct", provider: "openrouter", model: OR_MODEL },
      summary: null,
    });
    expect(run?.costUsd).toBeCloseTo(0.0018, 6);
    expect(await ledger.get(run!.id)).toMatchObject({ provider: "openrouter" });
    // No web pages on this route, whatever hosts the turn names.
    expect(openrouter.calls[0]).toMatchObject({ model: OR_MODEL, fetchHosts: [], maxFetches: 0 });
    expect(api.calls).toHaveLength(0);
  });

  it("GivenTheOpenRouterKeyIsNotSet_WhenATurnRuns_ThenTheClaudeApiRunsItAndTheRunSaysWhy", async () => {
    await route({ openrouter: true, api: true });
    openrouter.enabled = false;
    const outcome = await service().turn(call());

    expect(outcome).toMatchObject({ kind: "done", text: "From Claude" });
    expect(openrouter.calls).toHaveLength(0);
    expect((await allRuns()).map((r) => r.route.provider)).toEqual(["claude-api"]);
    expect(outcome.kind === "done" ? outcome.run.summary : null).toBe(
      `Ran on claude-api/claude-opus-5-5 after openrouter/${OR_MODEL} was skipped: the OpenRouter key is not set.`,
    );
  });

  it("GivenNoOpenRouterAdapter_WhenATurnRuns_ThenTheClaudeApiRunsIt", async () => {
    await route({ openrouter: true, api: true });
    const outcome = await service(null).turn(call());
    expect(outcome).toMatchObject({ kind: "done", text: "From Claude" });
    expect((await allRuns()).map((r) => r.route.provider)).toEqual(["claude-api"]);
  });

  it("GivenOpenRouterOff_WhenATurnRuns_ThenTheClaudeApiRunsIt", async () => {
    await route({ openrouter: false, api: true });
    expect(await service().turn(call())).toMatchObject({ kind: "done", text: "From Claude" });
    expect(openrouter.calls).toHaveLength(0);
  });

  it("GivenNoRouteIsUsable_WhenAskedOrATurnRuns_ThenChatIsOffWithTheReason", async () => {
    await route({ openrouter: false, api: false });
    const reason =
      `openrouter/${OR_MODEL}: the openrouter provider is off; ` +
      "and the Claude API provider is off in this project's model settings";
    expect(await service().status("web", "chat")).toEqual({ on: false, reason });
    expect(await service().turn(call())).toEqual({ kind: "off", reason });
    expect(await allRuns()).toEqual([]);
  });

  it("GivenOnlyAnOpenRouterRouteWithNoKey_WhenATurnRuns_ThenItFailsWithNoPaidCall", async () => {
    await route({ openrouter: true, api: false });
    openrouter.enabled = false;
    expect(await service().status("web", "chat")).toEqual({
      on: false,
      reason: "the OpenRouter key is not set",
    });
    const outcome = await service().turn(call());
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: "no paid call: the OpenRouter key is not set",
      spentMicroUsd: 0,
    });
  });

  it("GivenAnUnpricedOpenRouterModel_WhenATurnRuns_ThenThatRouteIsSkipped", async () => {
    await route({
      openrouter: true,
      api: true,
      strong: [{ harness: "opencode", provider: "openrouter", model: "unknown/model" }],
    });
    expect(await service().turn(call())).toMatchObject({ kind: "done", text: "From Claude" });
    expect(openrouter.calls).toHaveLength(0);
  });
});

describe("ChatService from the subscription to OpenRouter (AI-650)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenATurnThatNamesHostsAndOpenRouterNext_WhenItRuns_ThenTheSubscriptionKeepsIt", async () => {
    const runs = new InMemoryRunStore();
    const routing = new InMemoryRoutingConfigStore(() => NOW);
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-sub": { ...DEFAULT_ROUTING.providers["claude-sub"], chat: true },
          openrouter: { ...DEFAULT_ROUTING.providers.openrouter, enabled: true },
        },
        tiers: {
          ...DEFAULT_ROUTING.tiers,
          strong: [
            { harness: "claude-code", provider: "claude-sub", model: "opus" },
            { harness: "opencode", provider: "openrouter", model: OR_MODEL },
          ],
        },
      },
      null,
    );
    const sub = new InMemoryChatModel({ chunks: ["From the plan"], usage });
    const openrouter = new InMemoryChatModel({ chunks: ["From OpenRouter"], usage });
    const service = new ChatService(
      runs,
      new InMemoryChatModel(),
      new SpendGate(new InMemorySpendLedger(), PRICES, undefined, () => NOW),
      PRICES,
      routing,
      () => NOW,
      sub,
      catalog,
      openrouter,
    );
    const outcome = await service.turn({
      projectId: "web",
      step: "chat",
      system: "You help Andy decide what to do next.",
      messages: [{ role: "user", content: "See example.com" }],
      fetchHosts: ["example.com"],
      maxOutputTokens: 4_000,
      maxFetches: 3,
      onEvent: () => {},
    });
    // OpenRouter reads no pages either, so passing the turn on would gain nothing.
    expect(outcome).toMatchObject({ kind: "done", text: "From the plan" });
    expect(openrouter.calls).toHaveLength(0);
  });
});
