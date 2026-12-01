import { DEFAULT_ROUTING, type RoutingConfig } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { chatRouteFor, CLAUDE_API_PRICES, withClaudeApiPrices } from "./chat-route";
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
      reason: "the Claude API provider is off in this project's routing settings",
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
    ).toBe(CLAUDE_API_PRICES["claude-opus-5-5"]);
  });

  it("GivenAnUnlistedClaudeApiModel_ThenNoPrice", async () => {
    expect(
      await prices({ harness: "direct", provider: "claude-api", model: "claude-unknown" }),
    ).toBeNull();
  });

  it("GivenAnotherProvider_ThenTheFallback", async () => {
    expect(await prices({ harness: "direct", provider: "openrouter", model: "x/y" })).toEqual({
      priceInPerMTokUsd: 1,
      priceOutPerMTokUsd: 1,
    });
  });
});
