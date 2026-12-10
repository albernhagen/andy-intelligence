import {
  DEFAULT_ROUTING,
  ModelCatalog,
  type Route,
  type RoutingConfig,
  type UiStep,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  AGENT_MODE_REASON,
  CHAT_MODEL_BY_TIER,
  chatRouteFor,
  stepModeOf,
  uiStepOf,
  CLAUDE_API_PRICES,
  withClaudeApiPrices,
} from "./chat-route";
import { DEFAULT_MODEL_CATALOG } from "./model-catalog";
import { effectiveRouting } from "./route-resolver";

const withClaudeApi = (
  enabled: boolean,
  tier?: RoutingConfig["steps"]["brief-chat"],
): RoutingConfig => ({
  ...DEFAULT_ROUTING,
  providers: {
    ...DEFAULT_ROUTING.providers,
    "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled },
  },
  steps: tier ? { ...DEFAULT_ROUTING.steps, "brief-chat": tier } : DEFAULT_ROUTING.steps,
});

describe("chatRouteFor", () => {
  it("GivenTheDefaultRouting_ThenChatIsOff", () => {
    const result = chatRouteFor("brief-chat", effectiveRouting(DEFAULT_ROUTING, null));
    expect(result).toEqual({
      kind: "off",
      reason: "the Claude API provider is off in this project's model settings",
    });
  });

  it("GivenClaudeApiOn_ThenTheDefaultIsOpusOnTheStrongTier", () => {
    const result = chatRouteFor("brief-chat", effectiveRouting(withClaudeApi(true), null));
    expect(result).toEqual({
      kind: "route",
      tier: "strong",
      routes: [{ harness: "direct", provider: "claude-api", model: "claude-opus-5-5" }],
    });
  });

  it("GivenTheStepOnFast_ThenSonnet", () => {
    const result = chatRouteFor("brief-chat", effectiveRouting(withClaudeApi(true, "fast"), null));
    expect(result).toMatchObject({ tier: "fast", routes: [{ model: "claude-sonnet-5-5" }] });
  });

  it("GivenTheStepByTicketSize_ThenTheStrongTier", () => {
    const result = chatRouteFor(
      "brief-chat",
      effectiveRouting(withClaudeApi(true, "by_size"), null),
    );
    expect(result).toMatchObject({ tier: "strong", routes: [{ model: "claude-opus-5-5" }] });
  });

  it("GivenTheTierRoutedToFable_ThenChatUsesFable52", () => {
    const config: RoutingConfig = {
      ...withClaudeApi(true, "frontier"),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        frontier: [{ harness: "claude-code", provider: "claude-sub", model: "fable" }],
      },
    };
    const result = chatRouteFor("brief-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ tier: "frontier", routes: [{ model: "claude-fable-5-2" }] });
  });

  it.each([
    ["haiku", "claude-haiku-5-5"],
    ["Sonnet[1m]", "claude-sonnet-5-5"],
    ["claude-fable-5-2", "claude-fable-5-2"],
    ["claude-opus-4-1", "claude-opus-5-5"],
  ])("GivenTheTierFirstClaudeRouteIs%s_ThenChatUses%s", (model, expected) => {
    const config: RoutingConfig = {
      ...withClaudeApi(true),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        strong: [
          { harness: "opencode", provider: "openrouter", model: "openai/gpt-5" },
          { harness: "claude-code", provider: "claude-sub", model },
        ],
      },
    };
    const result = chatRouteFor("brief-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ routes: [{ model: expected }] });
  });

  it("GivenTheTiersFirstClaudeRouteNamesAnEffort_ThenChatCarriesIt", () => {
    const config: RoutingConfig = {
      ...withClaudeApi(true, "frontier"),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        frontier: [
          { harness: "claude-code", provider: "claude-sub", model: "fable", effort: "low" },
        ],
      },
    };
    const result = chatRouteFor("brief-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ routes: [{ model: "claude-fable-5-2", effort: "low" }] });
    const unpriced = chatRouteFor(
      "brief-chat",
      effectiveRouting(
        {
          ...config,
          tiers: {
            ...config.tiers,
            frontier: [
              {
                harness: "claude-code",
                provider: "claude-sub",
                model: "claude-foo-9",
                effort: "xhigh",
              },
            ],
          },
        },
        null,
      ),
    );
    // Falls back to the tier default model, so the route's effort is dropped with it.
    expect(unpriced).toMatchObject({ routes: [{ model: "claude-fable-5-2" }] });
    expect(unpriced.kind === "route" && unpriced.routes[0]!.effort).toBeFalsy();
    const older = chatRouteFor("brief-chat", effectiveRouting(config, null), {
      ...DEFAULT_MODEL_CATALOG,
      aliases: { ...DEFAULT_MODEL_CATALOG.aliases, fable: "claude-haiku-4-5" },
      models: {
        ...DEFAULT_MODEL_CATALOG.models,
        "claude-haiku-4-5": {
          ...DEFAULT_MODEL_CATALOG.models["claude-haiku-5-5"]!,
          id: "claude-haiku-4-5",
        },
      },
    });
    // An alias that resolves to a model without effort levels drops it too.
    expect(older).toMatchObject({ routes: [{ model: "claude-haiku-4-5" }] });
    expect(older.kind === "route" && older.routes[0]!.effort).toBeFalsy();
    const plain = chatRouteFor("brief-chat", effectiveRouting(withClaudeApi(true), null));
    expect(plain).toMatchObject({ routes: [{ model: "claude-opus-5-5" }] });
    expect(plain.kind === "route" && plain.routes[0]!.effort).toBeFalsy();
  });

  it("GivenATierWithNoClaudeRoute_ThenTheTierDefault", () => {
    const config: RoutingConfig = {
      ...withClaudeApi(true, "fast"),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        fast: [{ harness: "opencode", provider: "openrouter", model: "openai/gpt-5" }],
      },
    };
    const result = chatRouteFor("brief-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ routes: [{ model: "claude-sonnet-5-5" }] });
  });

  it("GivenAProjectThatTurnsClaudeApiOff_ThenChatIsOff", () => {
    const project = { ...withClaudeApi(false), scope: "project" as const, projectId: "web" };
    expect(chatRouteFor("brief-chat", effectiveRouting(withClaudeApi(true), project)).kind).toBe(
      "off",
    );
  });
});

describe("chatRouteFor with the subscription chat switch (AI-461)", () => {
  const withSub = (api: boolean, sub: { enabled: boolean; chat?: boolean }): RoutingConfig => ({
    ...withClaudeApi(api),
    providers: {
      ...withClaudeApi(api).providers,
      "claude-sub": { ...DEFAULT_ROUTING.providers["claude-sub"], ...sub },
    },
  });
  const providersOf = (config: RoutingConfig) => {
    const result = chatRouteFor("brief-chat", effectiveRouting(config, null));
    return result.kind === "route" ? result.routes.map((r) => r.provider) : result.kind;
  };

  it("GivenChatSetAndBothProvidersOn_ThenTheSubscriptionGoesFirst", () => {
    expect(providersOf(withSub(true, { enabled: true, chat: true }))).toEqual([
      "claude-sub",
      "claude-api",
    ]);
  });

  it("GivenChatSetAndClaudeApiOff_ThenOnlyTheSubscription", () => {
    const result = chatRouteFor(
      "plan-chat",
      effectiveRouting(withSub(false, { enabled: true, chat: true }), null),
    );
    expect(result).toEqual({
      kind: "route",
      tier: "strong",
      routes: [{ harness: "direct", provider: "claude-sub", model: "claude-opus-5-5" }],
    });
  });

  it("GivenChatUnsetOrFalse_ThenOnlyTheClaudeApi", () => {
    expect(providersOf(withSub(true, { enabled: true }))).toEqual(["claude-api"]);
    expect(providersOf(withSub(true, { enabled: true, chat: false }))).toEqual(["claude-api"]);
  });

  it("GivenChatSetButTheSubscriptionProviderOff_ThenItIsLeftOut", () => {
    expect(providersOf(withSub(true, { enabled: false, chat: true }))).toEqual(["claude-api"]);
    expect(providersOf(withSub(false, { enabled: false, chat: true }))).toBe("off");
  });
});

describe("withClaudeApiPrices", () => {
  const fallback = async () => ({ priceInPerMTokUsd: 1, priceOutPerMTokUsd: 1 });
  const prices = withClaudeApiPrices(fallback);

  it("GivenAClaudeApiRoute_ThenItsListPrice", async () => {
    expect(
      await prices({ harness: "direct", provider: "claude-api", model: "claude-opus-5-5" }),
    ).toEqual(CLAUDE_API_PRICES["claude-opus-5-5"]);
  });

  it("GivenAnUnlistedClaudeApiModel_ThenNoPrice", async () => {
    expect(
      await prices({ harness: "direct", provider: "claude-api", model: "claude-unknown" }),
    ).toBeNull();
  });

  it("GivenAnotherProviderOrAnAgentRoute_ThenTheFallback", async () => {
    expect(await prices({ harness: "opencode", provider: "openrouter", model: "x/y" })).toEqual({
      priceInPerMTokUsd: 1,
      priceOutPerMTokUsd: 1,
    });
    expect(await prices({ harness: "claude-code", provider: "claude-sub", model: "opus" })).toEqual(
      { priceInPerMTokUsd: 1, priceOutPerMTokUsd: 1 },
    );
  });

  it("GivenADirectOpenRouterRoute_ThenItsCatalogPriceOrNone", async () => {
    const withOpenRouter = withClaudeApiPrices(fallback, async () => OPENROUTER_CATALOG);
    expect(
      await withOpenRouter({ harness: "direct", provider: "openrouter", model: "openai/gpt-5" }),
    ).toEqual({
      priceInPerMTokUsd: 1,
      priceOutPerMTokUsd: 4,
      priceCacheReadPerMTokUsd: 0.1,
      priceCacheWritePerMTokUsd: 1.25,
    });
    // Unpriced: no price, so the gate refuses it (fail closed), never the fallback.
    expect(
      await withOpenRouter({ harness: "direct", provider: "openrouter", model: "x/y" }),
    ).toBeNull();
  });
});

/** The code catalog plus one OpenRouter model, as Andy would price it. */
const OPENROUTER_CATALOG: ModelCatalog = ModelCatalog.parse({
  ...DEFAULT_MODEL_CATALOG,
  models: {
    ...DEFAULT_MODEL_CATALOG.models,
    "openai/gpt-5": {
      id: "openai/gpt-5",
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
});

/** AI-650, ADR-0234: chat walks the step tier's routes in order, any provider with an adapter. */
describe("chatRouteFor on any provider the tier names (AI-650)", () => {
  const OR = { harness: "opencode", provider: "openrouter", model: "openai/gpt-5" } as const;
  const config = (opts: {
    openrouter: boolean;
    api: boolean;
    strong: RoutingConfig["tiers"]["strong"];
  }): RoutingConfig => ({
    ...withClaudeApi(opts.api),
    providers: {
      ...withClaudeApi(opts.api).providers,
      openrouter: { ...DEFAULT_ROUTING.providers.openrouter, enabled: opts.openrouter },
    },
    tiers: { ...DEFAULT_ROUTING.tiers, strong: opts.strong },
  });
  const resolve = (c: RoutingConfig, adapters?: ReadonlySet<Route["provider"]>) =>
    chatRouteFor("chat", effectiveRouting(c, null), OPENROUTER_CATALOG, adapters);
  const claude = { harness: "claude-code", provider: "claude-sub", model: "opus" } as const;

  it("GivenAUsableOpenRouterRouteFirst_ThenItRunsFirstAndClaudeIsTheFallback", () => {
    expect(resolve(config({ openrouter: true, api: true, strong: [OR, claude] }))).toEqual({
      kind: "route",
      tier: "strong",
      routes: [
        { harness: "direct", provider: "openrouter", model: "openai/gpt-5" },
        { harness: "direct", provider: "claude-api", model: "claude-opus-5-5" },
      ],
    });
  });

  it("GivenAClaudeRouteFirst_ThenClaudeRunsFirstAndOpenRouterIsTheFallback", () => {
    const result = resolve(config({ openrouter: true, api: true, strong: [claude, OR] }));
    expect(result.kind === "route" && result.routes.map((r) => r.provider)).toEqual([
      "claude-api",
      "openrouter",
    ]);
  });

  it("GivenTheSubscriptionAndClaudeApiFirst_ThenAtMostTwoRoutes", () => {
    const c = config({ openrouter: true, api: true, strong: [claude, OR] });
    c.providers["claude-sub"] = { ...c.providers["claude-sub"], chat: true };
    const result = resolve(c);
    expect(result.kind === "route" && result.routes.map((r) => r.provider)).toEqual([
      "claude-sub",
      "claude-api",
    ]);
  });

  it.each([
    ["off", { openrouter: false }, "the openrouter provider is off"],
    [
      "without an adapter",
      { adapters: new Set<Route["provider"]>(["claude-api"]) },
      "openrouter has no chat adapter",
    ],
    ["unpriced", { model: "x/y" }, "the model catalog has no price for it"],
  ])("GivenTheOpenRouterRoute%s_ThenClaudeRunsAlone", (_, opts, why) => {
    const route = { ...OR, model: "model" in opts ? opts.model : OR.model };
    const c = config({
      openrouter: "openrouter" in opts ? opts.openrouter : true,
      api: true,
      strong: [route, claude],
    });
    const adapters = "adapters" in opts ? opts.adapters : undefined;
    expect(resolve(c, adapters)).toMatchObject({ routes: [{ provider: "claude-api" }] });
    // With Claude off too, chat is off and the reason names the skipped route.
    expect(
      resolve(
        {
          ...c,
          providers: {
            ...c.providers,
            "claude-api": { ...c.providers["claude-api"], enabled: false },
          },
        },
        adapters,
      ),
    ).toEqual({
      kind: "off",
      reason: `openrouter/${route.model}: ${why}; and the Claude API provider is off in this project's model settings`,
    });
  });

  it("GivenOnlyAUsableOpenRouterRoute_ThenItRunsAlone", () => {
    expect(resolve(config({ openrouter: true, api: false, strong: [OR] }))).toEqual({
      kind: "route",
      tier: "strong",
      routes: [{ harness: "direct", provider: "openrouter", model: "openai/gpt-5" }],
    });
  });

  it("GivenAGoogleRoute_ThenItIsSkippedAsHavingNoChatAdapter", () => {
    const google = { harness: "jules", provider: "google-sub", model: "gemini" } as const;
    expect(resolve(config({ openrouter: false, api: false, strong: [google] }))).toEqual({
      kind: "off",
      reason:
        "google-sub/gemini: google-sub has no chat adapter; and the Claude API provider is off in this project's model settings",
    });
  });
});

describe("CHAT_MODEL_BY_TIER (AI-508)", () => {
  it("GivenTheDefaultTierModels_ThenEachTierFallsBackToItsAliasAsAPricedApiId", () => {
    expect(CHAT_MODEL_BY_TIER).toEqual({
      frontier: "claude-fable-5-2",
      strong: "claude-opus-5-5",
      fast: "claude-sonnet-5-5",
      cheap: "claude-haiku-5-5",
    });
    for (const id of Object.values(CHAT_MODEL_BY_TIER)) expect(CLAUDE_API_PRICES[id]).toBeDefined();
  });
});

/** AI-531, ADR-0207: a UI step set to agent reads its chat as off, so its agent task runs. */
describe("chatRouteFor with step modes (AI-531)", () => {
  const agent = (step: UiStep): RoutingConfig => ({
    ...withClaudeApi(true),
    modes: { ...DEFAULT_ROUTING.modes, [step]: "agent" },
  });

  it("GivenNoModesStored_ThenEveryStepIsInline", () => {
    expect(DEFAULT_ROUTING.modes).toEqual({
      brief: "inline",
      plan: "inline",
      ideate: "inline",
      refine: "inline",
      epic: "inline",
      chat: "inline",
    });
    expect(stepModeOf("brief", {})).toBe("inline");
  });

  it("GivenTheBriefSetToAgent_ThenBriefChatIsOffWithTheReasonAndOthersStayOn", () => {
    const routing = effectiveRouting(DEFAULT_ROUTING, agent("brief"), "web");
    expect(chatRouteFor("brief-chat", routing)).toEqual({ kind: "off", reason: AGENT_MODE_REASON });
    expect(chatRouteFor("plan-chat", routing).kind).toBe("route");
    expect(chatRouteFor("milestone-chat", routing).kind).toBe("route");
  });

  it("GivenEachUiStepSetToAgent_ThenItsOwnChatStepIsOff", () => {
    for (const [step, chat] of [
      ["plan", "plan-chat"],
      ["ideate", "ideate-chat"],
      ["refine", "refine-chat"],
      ["epic", "epic-chat"],
      ["chat", "chat"],
    ] as const) {
      const routing = effectiveRouting(DEFAULT_ROUTING, agent(step), "web");
      expect(chatRouteFor(chat, routing).kind).toBe("off");
    }
  });

  it("GivenTheChatSetToAgent_ThenItReadsAsOffWithTheSettingNamed", () => {
    // AI-644: the chat's agent form lands with AI-649; until then agent means chat off.
    const routing = effectiveRouting(DEFAULT_ROUTING, agent("chat"), "web");
    expect(chatRouteFor("chat", routing)).toEqual({ kind: "off", reason: AGENT_MODE_REASON });
  });

  it("GivenTheMilestoneInterview_ThenItHasNoUiStep", () => {
    expect(uiStepOf("milestone-chat")).toBeNull();
    expect(uiStepOf("refine-chat")).toBe("refine");
  });
});
