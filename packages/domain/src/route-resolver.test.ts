import {
  DEFAULT_ROUTING,
  type Route,
  type RoutingConfig,
  type Size,
  type TierKey,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { buildRoute } from "./builds";
import {
  effectiveRouting,
  resolveRoute,
  resolveWorkflowRoute,
  skippedText,
} from "./route-resolver";

/** AI-238: M9.6 first usable route; AI-435: a project's routing replaces global. */

const claude = (model: string): Route => ({
  harness: "claude-code",
  provider: "claude-sub",
  model,
});
/** A route on the Claude API, off in the default routing. */
const api = (model = "sonnet"): Route => ({
  harness: "claude-code",
  provider: "claude-api",
  model,
});
const config = (change: (c: RoutingConfig) => void = () => {}): RoutingConfig => {
  const c = structuredClone(DEFAULT_ROUTING);
  change(c);
  return c;
};
const project = (change: (c: RoutingConfig) => void = () => {}): RoutingConfig =>
  config((c) => {
    c.scope = "project";
    c.projectId = "ai";
    change(c);
  });
const defaults = effectiveRouting(DEFAULT_ROUTING, null);

describe("default routing picks today's routes", () => {
  it.each<[Size, string]>([
    ["S", "sonnet"],
    ["M", "opus"],
    ["L", "opus"],
  ])("GivenSize%s_WhenEachTicketStepResolves_ThenModel%s", (size, model) => {
    for (const step of ["build", "sync", "fix"] as const) {
      const resolved = buildRoute({ size, overrides: {} }, defaults, step);
      expect(resolved.route).toEqual(claude(model));
      expect(resolved.skipped).toEqual([]);
    }
  });

  it.each<[TierKey, string]>([
    ["frontier", "fable"],
    ["strong", "opus"],
    ["fast", "sonnet"],
    ["cheap", "haiku"],
  ])("GivenTierPin%s_WhenABuildResolves_ThenModel%s", (tier, model) => {
    expect(buildRoute({ size: "M", overrides: { tier } }, defaults).route).toEqual(claude(model));
  });

  it("GivenAnyTicket_WhenRefineResolves_ThenThePlanningGroupsStrongTier", () => {
    for (const size of ["S", "M", "L"] as const) {
      expect(
        buildRoute({ size, overrides: { tier: "frontier" } }, defaults, "refine").route,
      ).toEqual(claude("opus"));
    }
  });

  it("GivenNoSize_WhenABuildResolves_ThenTheFastTier", () => {
    expect(buildRoute({ size: null, overrides: {} })).toMatchObject({
      tier: "fast",
      route: claude("sonnet"),
    });
  });
});

describe("effectiveRouting: a project's own routing replaces global (AI-435)", () => {
  const other = (change: (c: RoutingConfig) => void = () => {}) =>
    project((c) => {
      c.projectId = "web";
      change(c);
    });

  it("GivenAProjectThatEnablesAProviderGlobalDisables_WhenRead_ThenItIsOn", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      other((c) => (c.providers["claude-api"].enabled = true)),
    );
    expect(routing.providers["claude-api"].enabled).toBe(true);
  });

  it("GivenAProjectThatDisablesAProvider_WhenRead_ThenItIsOff", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      other((c) => (c.providers["claude-sub"].enabled = false)),
    );
    expect(routing.providers["claude-sub"].enabled).toBe(false);
  });

  it("GivenDifferentLevels_WhenRead_ThenTheProjectLevelsStand", () => {
    const levels = { enabled: true, reservePct: 5, warnPct: 90, pausePct: 95 };
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      other((c) => (c.providers["claude-sub"] = levels)),
    );
    expect(routing.providers["claude-sub"]).toEqual(levels);
  });

  it("GivenAProjectTierWithARouteGlobalLacks_WhenRead_ThenTheProjectTierStandsInOrder", () => {
    const tier = [claude("haiku"), claude("sonnet"), claude("opus")];
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      other((c) => (c.tiers.strong = tier)),
    );
    expect(routing.tiers.strong).toEqual(tier);
  });

  it("GivenGlobalChangedAfterAProjectSavedItsOwn_WhenRead_ThenTheProjectStands", () => {
    const global = config((c) => {
      c.groups.building = "strong";
      c.tiers.fast = [claude("opus")];
    });
    const routing = effectiveRouting(global, other());
    expect(routing.groups.building).toBe("by_size");
    expect(routing.tiers.fast).toEqual([claude("sonnet")]);
    expect(effectiveRouting(global, null).groups.building).toBe("strong");
  });

  it("GivenAProjectThatPicksAnotherTierForAGroup_WhenResolved_ThenEveryStepInItUsesIt", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      other((c) => (c.groups.planning = "fast")),
    );
    expect(resolveRoute("refine", "strong", routing).route).toEqual(claude("sonnet"));
    expect(resolveRoute("plan-epic", "strong", routing).route).toEqual(claude("sonnet"));
    expect(resolveRoute("review", "fast", routing).route).toEqual(claude("opus"));
  });
});

describe("effectiveRouting: always-on providers (AI-435)", () => {
  it("GivenProjectAIWithClaudeApiOffInItsConfig_WhenRead_ThenItIsOn", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      project((c) => (c.providers["claude-api"].enabled = false)),
    );
    expect(routing.providers["claude-api"].enabled).toBe(true);
  });

  it("GivenProjectAIWithNoConfigAndGlobalClaudeApiOff_WhenRead_ThenItIsOn", () => {
    expect(effectiveRouting(DEFAULT_ROUTING, null, "ai").providers["claude-api"].enabled).toBe(
      true,
    );
  });

  it("GivenAnotherProjectOrGlobal_WhenRead_ThenClaudeApiFollowsTheConfig", () => {
    expect(effectiveRouting(DEFAULT_ROUTING, null, "web").providers["claude-api"].enabled).toBe(
      false,
    );
    expect(effectiveRouting(DEFAULT_ROUTING, null).providers["claude-api"].enabled).toBe(false);
  });
});

describe("resolveRoute: the first usable route", () => {
  it("GivenTheFirstRouteOnADisabledProvider_WhenResolved_ThenTheNextAndWhyTheFirstWasSkipped", () => {
    const routing = effectiveRouting(
      config((c) => (c.tiers.strong = [api(), claude("opus")])),
      null,
    );
    const resolved = resolveRoute("build", "strong", routing);
    expect(resolved.route).toEqual(claude("opus"));
    expect(resolved.skipped).toEqual([{ route: api(), reason: "provider claude-api is off" }]);
  });

  it("GivenTheFirstRouteIncompatible_WhenResolved_ThenTheNextWithTheCompatibilityReason", () => {
    const bad: Route = { harness: "direct", provider: "claude-sub", model: "opus" };
    const routing = effectiveRouting(
      config((c) => {
        c.tiers.fast = [bad, claude("sonnet")];
      }),
      null,
    );
    const resolved = resolveRoute("build", "fast", routing);
    expect(resolved.route).toEqual(claude("sonnet"));
    expect(resolved.skipped[0]?.reason).toContain("doesn't run on provider claude-sub");
  });

  it("GivenNoUsableRoute_WhenResolved_ThenNoRouteAndEverySkipListed", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      project((c) => (c.providers["claude-sub"].enabled = false)),
    );
    const resolved = resolveRoute("build", "strong", routing);
    expect(resolved).toMatchObject({ route: null, tier: "strong" });
    expect(skippedText(resolved.skipped)).toBe(
      "claude-code/claude-sub/opus skipped: provider claude-sub is off",
    );
  });
});

describe("resolveRoute: the ticket's model pin", () => {
  it("GivenACompatiblePinInTheRouting_WhenABuildResolves_ThenThePinIsUsed", () => {
    const resolved = buildRoute({ size: "S", overrides: { modelPin: claude("opus") } }, defaults);
    expect(resolved).toMatchObject({ route: claude("opus"), tier: "fast", skipped: [] });
  });

  it("GivenAPinNoTierHas_WhenABuildResolves_ThenTheTierRouteAndWhyThePinWasSkipped", () => {
    const resolved = buildRoute(
      { size: "S", overrides: { modelPin: claude("claude-opus-4-1") } },
      defaults,
    );
    expect(resolved.route).toEqual(claude("sonnet"));
    expect(resolved.skipped[0]?.reason).toBe(
      "the ticket's model pin: not a route in this project's routing",
    );
  });

  it("GivenAProjectThatDropsOpus_WhenATicketPinsOpus_ThenThePinIsSkipped", () => {
    const routing = effectiveRouting(
      DEFAULT_ROUTING,
      project((c) => {
        c.tiers.frontier = [claude("sonnet")];
        c.tiers.strong = [claude("sonnet")];
        c.tiers.fast = [claude("sonnet")];
        c.tiers.cheap = [claude("sonnet")];
      }),
    );
    // Every tier of the project's own routing holds only Sonnet, so Opus is in none.
    const resolved = buildRoute({ size: "S", overrides: { modelPin: claude("opus") } }, routing);
    expect(resolved.route).toEqual(claude("sonnet"));
    expect(resolved.skipped[0]?.reason).toContain("not a route in this project's routing");
  });

  it("GivenAPinInATierButOnADisabledProvider_WhenABuildResolves_ThenSkippedForTheProvider", () => {
    const routing = effectiveRouting(
      config((c) => (c.tiers.strong = [api(), claude("opus")])),
      null,
    );
    const resolved = buildRoute({ size: "M", overrides: { modelPin: api() } }, routing);
    expect(resolved.route).toEqual(claude("opus"));
    expect(resolved.skipped[0]?.reason).toBe("the ticket's model pin: provider claude-api is off");
  });

  it("GivenAPin_WhenAFixedTierStepResolves_ThenThePinIsIgnoredLikeTheTierPin", () => {
    expect(
      buildRoute({ size: "M", overrides: { modelPin: claude("sonnet") } }, defaults, "refine")
        .route,
    ).toEqual(claude("opus"));
  });
});

describe("a workflow's route (AI-1046)", () => {
  it("GivenTheDefaults_WhenTheWeeklyReviewsWorkflowResolves_ThenFableOnTheSubscription", () => {
    expect(resolveWorkflowRoute("weekly-reviews", defaults)).toEqual({
      route: claude("fable"),
      tier: "frontier",
      skipped: [],
    });
  });

  it("GivenTheGroupBySize_WhenResolved_ThenStrongAsThereIsNoTicket", () => {
    const routing = effectiveRouting(
      config((c) => (c.groups["weekly-reviews"] = "by_size")),
      null,
    );
    expect(resolveWorkflowRoute("weekly-reviews", routing).route).toEqual(claude("opus"));
  });

  it("GivenAnApiRouteFirst_WhenResolved_ThenItIsSkippedForTheSubscriptionRoute", () => {
    const routing = effectiveRouting(
      config((c) => {
        c.providers["claude-api"].enabled = true;
        c.tiers.frontier = [api("fable"), claude("opus")];
      }),
      null,
    );
    const resolved = resolveWorkflowRoute("weekly-reviews", routing);
    expect(resolved.route).toEqual(claude("opus"));
    expect(resolved.skipped[0]?.reason).toContain("subscription token");
  });

  it("GivenNoSubscriptionRoute_WhenResolved_ThenNoRoute", () => {
    const routing = effectiveRouting(
      config((c) => (c.tiers.frontier = [api("fable")])),
      null,
    );
    expect(resolveWorkflowRoute("weekly-reviews", routing).route).toBeNull();
  });
});
