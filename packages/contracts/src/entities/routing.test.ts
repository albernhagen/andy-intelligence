import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROUTING,
  ROUTING_LIMITS,
  RoutingConfig,
  RoutingConfigInput,
  nextRoutingStamp,
} from "./routing";

/** AI-230: M9.3: the routing config schema and today's default. */
describe("routing config", () => {
  const { scope, projectId, providers, tiers, steps, modes, sizeTiers } = DEFAULT_ROUTING;
  const input: RoutingConfigInput = {
    scope,
    projectId,
    providers,
    tiers,
    steps,
    modes,
    sizeTiers,
  };
  const edit = (change: (c: RoutingConfigInput) => void) => {
    const copy = structuredClone(input);
    change(copy);
    return RoutingConfigInput.safeParse(copy).success;
  };

  it("GivenAConfigStoredBeforeStepModes_WhenRead_ThenEveryStepIsInline", () => {
    const old = structuredClone(DEFAULT_ROUTING) as Record<string, unknown>;
    delete old.modes;
    expect(RoutingConfig.parse(old).modes).toEqual({
      brief: "inline",
      plan: "inline",
      ideate: "inline",
      refine: "inline",
      epic: "inline",
      chat: "inline",
    });
    const partial = { ...old, modes: { plan: "agent" } };
    expect(RoutingConfig.parse(partial).modes.plan).toBe("agent");
    expect(RoutingConfig.parse(partial).modes.brief).toBe("inline");
    expect(RoutingConfig.safeParse({ ...old, modes: { brief: "maybe" } }).success).toBe(false);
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

  it("GivenAConfigStoredBeforeTheProjectTaskSteps_WhenRead_ThenTheyReadAsStrong", () => {
    const old = structuredClone(DEFAULT_ROUTING) as Record<string, unknown> & {
      steps: Record<string, string>;
    };
    delete old.steps["plan-project"];
    delete old.steps.ideate;
    const read = RoutingConfig.parse(old);
    expect(read.steps["plan-project"]).toBe("strong");
    expect(read.steps.ideate).toBe("strong");
    expect(read.steps.refine).toBe("fast");
  });

  it("GivenAStoredTierForAProjectTaskStep_WhenRead_ThenItIsKept", () => {
    const stored = structuredClone(DEFAULT_ROUTING);
    stored.steps.ideate = "fast";
    expect(RoutingConfig.parse(stored).steps.ideate).toBe("fast");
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

  it("GivenTheDefault_WhenStepsRead_ThenRefineIsFastAndBuildFollowsSize", () => {
    expect(DEFAULT_ROUTING.steps).toMatchObject({
      refine: "fast",
      plan: "by_size",
      build: "by_size",
      sync: "by_size",
    });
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
      steps: Record<string, string>;
    };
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
    expect("scout" in read.steps).toBe(false);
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

  it("GivenAConfigStoredBeforeTheSummarizeStep_WhenRead_ThenItReadsAsFast", () => {
    const stored = structuredClone(DEFAULT_ROUTING);
    delete (stored.steps as Partial<typeof stored.steps>).summarize;
    stored.steps.refine = "strong";
    const read = RoutingConfig.parse(stored);
    expect(read.steps.summarize).toBe("fast");
    expect(read.steps.refine).toBe("strong");
  });

  it("GivenAConfigStoredBeforeThePlanEpicStep_WhenRead_ThenItReadsAsStrong", () => {
    const stored = structuredClone(DEFAULT_ROUTING);
    delete (stored.steps as Partial<typeof stored.steps>)["plan-epic"];
    expect(RoutingConfig.parse(stored).steps["plan-epic"]).toBe("strong");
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
