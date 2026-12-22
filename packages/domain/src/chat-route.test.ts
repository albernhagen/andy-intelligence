import { DEFAULT_ROUTING, type RoutingConfig } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  CHAT_MODEL_BY_TIER,
  chatRouteFor,
  CLAUDE_API_PRICES,
  withClaudeApiPrices,
} from "./chat-route";
import { DEFAULT_MODEL_CATALOG } from "./model-catalog";
import { effectiveRouting } from "./route-resolver";

const withClaudeApi = (
  enabled: boolean,
  tier?: RoutingConfig["groups"]["planning"],
): RoutingConfig => ({
  ...DEFAULT_ROUTING,
  providers: {
    ...DEFAULT_ROUTING.providers,
    "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled },
  },
  // plan-chat is a planning step (AI-777).
  groups: tier ? { ...DEFAULT_ROUTING.groups, planning: tier } : DEFAULT_ROUTING.groups,
});

describe("chatRouteFor", () => {
  it("GivenTheDefaultRouting_ThenChatIsOff", () => {
    const result = chatRouteFor("plan-chat", effectiveRouting(DEFAULT_ROUTING, null));
    expect(result).toEqual({
      kind: "off",
      reason: "the Claude API provider is off in this project's model settings",
    });
  });

  it("GivenClaudeApiOn_ThenTheDefaultIsOpusOnTheStrongTier", () => {
    const result = chatRouteFor("plan-chat", effectiveRouting(withClaudeApi(true), null));
    expect(result).toEqual({
      kind: "route",
      tier: "strong",
      route: { harness: "direct", provider: "claude-api", model: "claude-opus-5-5" },
    });
  });

  it("GivenTheWeeklySummary_ThenItRunsOnTheWeeklyReviewsGroupFableByDefault", () => {
    // AI-1046: summary-chat is in Weekly reviews (frontier), not Reviewing.
    expect(chatRouteFor("summary-chat", effectiveRouting(withClaudeApi(true), null))).toEqual({
      kind: "route",
      tier: "frontier",
      route: { harness: "direct", provider: "claude-api", model: "claude-fable-5-2" },
    });
    const strong: RoutingConfig = {
      ...withClaudeApi(true),
      groups: { ...DEFAULT_ROUTING.groups, "weekly-reviews": "strong", reviewing: "cheap" },
    };
    expect(chatRouteFor("summary-chat", effectiveRouting(strong, null))).toMatchObject({
      tier: "strong",
      route: { model: "claude-opus-5-5" },
    });
  });

  it("GivenTheStepOnFast_ThenSonnet", () => {
    const result = chatRouteFor("plan-chat", effectiveRouting(withClaudeApi(true, "fast"), null));
    expect(result).toMatchObject({ tier: "fast", route: { model: "claude-sonnet-5-5" } });
  });

  it("GivenTheStepByTicketSize_ThenTheStrongTier", () => {
    const result = chatRouteFor(
      "plan-chat",
      effectiveRouting(withClaudeApi(true, "by_size"), null),
    );
    expect(result).toMatchObject({ tier: "strong", route: { model: "claude-opus-5-5" } });
  });

  it("GivenTheTierRoutedToFable_ThenChatUsesFable52", () => {
    const config: RoutingConfig = {
      ...withClaudeApi(true, "frontier"),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        frontier: [{ harness: "claude-code", provider: "claude-sub", model: "fable" }],
      },
    };
    const result = chatRouteFor("plan-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ tier: "frontier", route: { model: "claude-fable-5-2" } });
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
          { harness: "claude-code", provider: "claude-sub", model: "gpt-5" },
          { harness: "claude-code", provider: "claude-sub", model },
        ],
      },
    };
    const result = chatRouteFor("plan-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ route: { model: expected } });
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
    const result = chatRouteFor("plan-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ route: { model: "claude-fable-5-2", effort: "low" } });
    const unpriced = chatRouteFor(
      "plan-chat",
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
    expect(unpriced).toMatchObject({ route: { model: "claude-fable-5-2" } });
    expect(unpriced.kind === "route" && unpriced.route.effort).toBeFalsy();
    const older = chatRouteFor("plan-chat", effectiveRouting(config, null), {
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
    expect(older).toMatchObject({ route: { model: "claude-haiku-4-5" } });
    expect(older.kind === "route" && older.route.effort).toBeFalsy();
    const plain = chatRouteFor("plan-chat", effectiveRouting(withClaudeApi(true), null));
    expect(plain).toMatchObject({ route: { model: "claude-opus-5-5" } });
    expect(plain.kind === "route" && plain.route.effort).toBeFalsy();
  });

  it("GivenATierWithNoClaudeRoute_ThenTheTierDefault", () => {
    const config: RoutingConfig = {
      ...withClaudeApi(true, "fast"),
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        fast: [{ harness: "claude-code", provider: "claude-sub", model: "gpt-5" }],
      },
    };
    const result = chatRouteFor("plan-chat", effectiveRouting(config, null));
    expect(result).toMatchObject({ route: { model: "claude-sonnet-5-5" } });
  });

  it("GivenAProjectThatTurnsClaudeApiOff_ThenChatIsOff", () => {
    const project = { ...withClaudeApi(false), scope: "project" as const, projectId: "web" };
    expect(chatRouteFor("plan-chat", effectiveRouting(withClaudeApi(true), project)).kind).toBe(
      "off",
    );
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

  it("GivenAnotherProvider_ThenTheFallback", async () => {
    expect(await prices({ harness: "claude-code", provider: "claude-sub", model: "opus" })).toEqual(
      {
        priceInPerMTokUsd: 1,
        priceOutPerMTokUsd: 1,
      },
    );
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

/** AI-777: the inline-or-agent choice is gone; a chat step always runs as one direct turn. */
describe("chatRouteFor without step modes (AI-777)", () => {
  it("GivenAConfigStoredWithAStepSetToAgent_ThenItsChatStillRunsDirect", () => {
    const stored = { ...withClaudeApi(true), modes: { brief: "agent", chat: "agent" } };
    const routing = effectiveRouting(DEFAULT_ROUTING, stored, "web");
    expect(chatRouteFor("plan-chat", routing).kind).toBe("route");
    expect(chatRouteFor("chat", routing)).toMatchObject({ route: { harness: "direct" } });
  });
});
