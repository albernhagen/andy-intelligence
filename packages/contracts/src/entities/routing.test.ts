import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROUTING,
  ROUTING_LIMITS,
  RoutingConfig,
  RoutingConfigInput,
  STEP_GROUP_OF,
  groupTiersFromSteps,
  nextRoutingStamp,
  stepTierOf,
} from "./routing";

/** AI-230: M9.3: the routing config schema and today's default. */
describe("routing config", () => {
  const { scope, projectId, providers, tiers, groups, sizeTiers } = DEFAULT_ROUTING;
  const input: RoutingConfigInput = {
    scope,
    projectId,
    providers,
    tiers,
    groups,
    sizeTiers,
  };
  const edit = (change: (c: RoutingConfigInput) => void) => {
    const copy = structuredClone(input);
    change(copy);
    return RoutingConfigInput.safeParse(copy).success;
  };

  /** A config as stored before AI-777: one tier per step, and each UI step's mode. */
  const perStep = (steps: Record<string, string>) => {
    const old = structuredClone(DEFAULT_ROUTING) as Record<string, unknown>;
    delete old.groups;
    return { ...old, steps, modes: { brief: "agent", chat: "inline" } };
  };

  it("GivenAConfigStoredPerStep_WhenRead_ThenEachGroupTakesItsStepsMostCommonTier", () => {
    const read = RoutingConfig.parse(
      perStep({
        // planning: one fast, one by size, nine strong from the later-step defaults.
        refine: "fast",
        plan: "by_size",
        build: "frontier",
        fix: "frontier",
        sync: "by_size",
        review: "fast",
        verify: "fast",
        summarize: "fast",
        "architecture-review": "cheap",
        "design-review": "fast",
        "product-review": "fast",
        chat: "fast",
        "refine-chat": "fast",
      }),
    );
    expect(read.groups).toEqual({
      chat: "fast",
      planning: "strong",
      building: "frontier",
      reviewing: "fast",
      // AI-1046: a group added after the per-step tiers reads at its default, not its steps' tiers.
      "weekly-reviews": "frontier",
    });
    expect("steps" in read).toBe(false);
    expect("modes" in read).toBe(false);
  });

  it("GivenAStoredTie_WhenRead_ThenTheGroupDefaultWinsElseTheFirstTierInOrder", () => {
    expect(groupTiersFromSteps({ chat: "strong", "refine-chat": "fast" }).chat).toBe("strong");
    expect(groupTiersFromSteps({ chat: "cheap", "refine-chat": "fast" }).chat).toBe("fast");
  });

  it("GivenTheOldDefaultSteps_WhenUpgraded_ThenTheGroupsMatchTheNewDefaults", () => {
    const read = RoutingConfig.parse(
      perStep({
        refine: "fast",
        plan: "by_size",
        build: "by_size",
        review: "fast",
        verify: "fast",
        sync: "by_size",
      }),
    );
    expect(read.groups).toEqual(DEFAULT_ROUTING.groups);
  });

  it("GivenAConfigWithGroups_WhenReadWithAMissingGroup_ThenItReadsAsItsDefault", () => {
    const stored = { ...structuredClone(DEFAULT_ROUTING), groups: { building: "fast" } };
    expect(RoutingConfig.parse(stored).groups).toEqual({
      ...DEFAULT_ROUTING.groups,
      building: "fast",
    });
    const bad = { ...structuredClone(DEFAULT_ROUTING), groups: { chat: "huge" } };
    expect(RoutingConfig.safeParse(bad).success).toBe(false);
  });

  it("GivenAGroupTier_WhenAStepIsRouted_ThenItRunsOnItsGroupsTier", () => {
    const config = { groups: { ...DEFAULT_ROUTING.groups, reviewing: "cheap" as const } };
    expect(stepTierOf(config, "review")).toBe("cheap");
    expect(stepTierOf(config, "design-review")).toBe("frontier");
    expect(stepTierOf(config, "build")).toBe("by_size");
    expect(STEP_GROUP_OF["refine-chat"]).toBe("chat");
  });

  it("GivenAConfigStoredBeforeSizeTiers_WhenRead_ThenSizesMapToTheDefaultTiers", () => {
    const old = structuredClone(DEFAULT_ROUTING) as Record<string, unknown>;
    delete old.sizeTiers;
    expect(RoutingConfig.parse(old).sizeTiers).toEqual({ S: "fast", M: "strong", L: "strong" });
    const partial = { ...old, sizeTiers: { L: "frontier" } };
    expect(RoutingConfig.parse(partial).sizeTiers).toEqual({
      S: "fast",
      M: "strong",
      L: "frontier",
    });
    expect(RoutingConfig.safeParse({ ...old, sizeTiers: { S: "huge" } }).success).toBe(false);
    expect(RoutingConfig.safeParse({ ...old, sizeTiers: { XL: "fast" } }).success).toBe(false);
  });

  it("GivenTheDefault_WhenRead_ThenFastIsSonnetAndStrongIsOpusOnClaudeOnly", () => {
    const claude = { harness: "claude-code", provider: "claude-sub" };
    expect(DEFAULT_ROUTING.tiers.fast).toEqual([{ ...claude, model: "sonnet" }]);
    expect(DEFAULT_ROUTING.tiers.strong).toEqual([{ ...claude, model: "opus" }]);
    expect(DEFAULT_ROUTING.providers["claude-sub"].enabled).toBe(true);
    expect(DEFAULT_ROUTING.providers["claude-api"].enabled).toBe(false);
    expect(Object.keys(DEFAULT_ROUTING.providers).sort()).toEqual(["claude-api", "claude-sub"]);
    expect(DEFAULT_ROUTING).toMatchObject({ scope: "global", projectId: null, updatedAt: null });
  });

  it("GivenTheDefault_WhenGroupsRead_ThenBuildingBySizeWeeklyReviewsFrontierTheRestStrong", () => {
    expect(DEFAULT_ROUTING.groups).toEqual({
      chat: "strong",
      planning: "strong",
      building: "by_size",
      reviewing: "strong",
      "weekly-reviews": "frontier",
    });
  });

  it("GivenAConfigStoredBeforeWeeklyReviews_WhenRead_ThenTheGroupIsFrontier", () => {
    const { "weekly-reviews": _w, ...groups } = DEFAULT_ROUTING.groups;
    const stored = {
      ...structuredClone(DEFAULT_ROUTING),
      groups: { ...groups, reviewing: "fast" },
    };
    expect(RoutingConfig.parse(stored).groups).toMatchObject({
      reviewing: "fast",
      "weekly-reviews": "frontier",
    });
    for (const step of ["architecture-review", "design-review", "product-review", "summary-chat"]) {
      expect(STEP_GROUP_OF[step as keyof typeof STEP_GROUP_OF]).toBe("weekly-reviews");
    }
  });

  it("GivenATierAtTheCap_WhenParsed_ThenAcceptedButOneMoreIsRefused", () => {
    const route = input.tiers.fast[0]!;
    const routes = (n: number) => Array.from({ length: n }, () => route);
    expect(edit((c) => (c.tiers.fast = routes(ROUTING_LIMITS.routesPerTier)))).toBe(true);
    expect(edit((c) => (c.tiers.fast = routes(ROUTING_LIMITS.routesPerTier + 1)))).toBe(false);
    expect(edit((c) => (c.tiers.fast = []))).toBe(false);
  });

  it("GivenWarnAbovePause_WhenParsed_ThenRefused", () => {
    expect(edit((c) => (c.providers["claude-sub"].warnPct = 90))).toBe(false);
  });

  it("GivenAConfigStoredWithRemovedOptions_WhenRead_ThenTheyAreDroppedAndTiersFallBack", () => {
    // ADR-0273: the Google subscription, OpenRouter, Jules, OpenCode, the model check step and
    // the subscription chat switch are gone; a document stored before still loads.
    const stored = structuredClone(DEFAULT_ROUTING) as unknown as {
      providers: Record<string, Record<string, unknown>>;
      tiers: Record<string, Record<string, unknown>[]>;
      groups?: unknown;
      steps: Record<string, string>;
    };
    delete stored.groups;
    stored.steps = { review: "fast" };
    stored.providers["claude-sub"]!.chat = true;
    stored.providers["claude-sub"]!.dailyTaskLimit = null;
    stored.providers["google-sub"] = { enabled: true, reservePct: 20, warnPct: 70, pausePct: 80 };
    stored.providers.openrouter = { enabled: false, reservePct: 0, warnPct: 70, pausePct: 80 };
    stored.steps.scout = "fast";
    stored.tiers.cheap = [{ harness: "opencode", provider: "openrouter", model: "x/y" }];
    stored.tiers.fast = [
      { harness: "jules", provider: "google-sub", model: "jules" },
      { harness: "claude-code", provider: "claude-api", model: "sonnet" },
    ];
    const read = RoutingConfig.parse(stored);
    expect(Object.keys(read.providers).sort()).toEqual(["claude-api", "claude-sub"]);
    expect(read.providers["claude-sub"]).toEqual({
      enabled: true,
      reservePct: 20,
      warnPct: 70,
      pausePct: 80,
    });
    expect(read.groups.reviewing).toBe("strong");
    expect(read.tiers.cheap).toEqual(DEFAULT_ROUTING.tiers.cheap);
    expect(read.tiers.fast).toEqual([
      { harness: "claude-code", provider: "claude-api", model: "sonnet" },
    ]);
  });

  it("GivenADirectRouteInATier_WhenRead_ThenItIsDroppedAsAChatOnlyHarness", () => {
    const stored = structuredClone(DEFAULT_ROUTING);
    stored.tiers.strong = [
      { harness: "direct", provider: "claude-api", model: "opus" },
      ...stored.tiers.strong,
    ];
    expect(RoutingConfig.parse(stored).tiers.strong).toEqual(DEFAULT_ROUTING.tiers.strong);
  });

  it("GivenAScopeAndProjectIdThatDisagree_WhenParsed_ThenRefused", () => {
    expect(edit((c) => Object.assign(c, { scope: "project", projectId: "ai" }))).toBe(true);
    expect(edit((c) => (c.scope = "project"))).toBe(false);
    expect(edit((c) => (c.projectId = "ai"))).toBe(false);
    expect(edit((c) => Object.assign(c, { scope: "project", projectId: "a/b" }))).toBe(false);
  });

  it("GivenAMissingProviderTierOrStep_WhenParsed_ThenRefused", () => {
    expect(edit((c) => delete (c.tiers as Partial<typeof c.tiers>).cheap)).toBe(false);
  });

  it("GivenAStoredConfigWithoutAStamp_WhenParsed_ThenRefused", () => {
    expect(RoutingConfig.safeParse(input).success).toBe(false);
  });

  it("GivenAPreviousStampInTheFuture_WhenStamped_ThenOneMillisecondLater", () => {
    expect(nextRoutingStamp("2026-11-21T10:00:00.000Z", new Date("2026-11-21T09:00:00.000Z"))).toBe(
      "2026-11-21T10:00:00.001Z",
    );
    expect(nextRoutingStamp(null, new Date("2026-11-21T09:00:00.000Z"))).toBe(
      "2026-11-21T09:00:00.000Z",
    );
  });
});
