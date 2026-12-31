import {
  InMemoryQuotaStore,
  DEFAULT_ROUTING,
  type ProviderKey,
  type ProviderRouting,
  type QuotaLevel,
  type QuotaReading,
  type Route,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  chooseRoute,
  dispatchQuotaLevel,
  lowestThresholds,
  stopAllThresholds,
  quotaBrakeReached,
  routeAvailability,
  subscriptionLevel,
  syncFixQuotaLevel,
  type RouteAvailability,
} from "./route-fallback";
import type { EffectiveRouting, RouteCandidate } from "./route-resolver";

/** AI-261: M10.14: Quota-aware route fallback (pure parts). */

const NOW = new Date("2026-11-21T12:00:00.000Z");
const DISCARD = { by: "user:andy", at: NOW.toISOString() };
const OPUS: Route = { harness: "claude-code", provider: "claude-sub", model: "opus" };
const SONNET: Route = { harness: "claude-code", provider: "claude-sub", model: "sonnet" };
const PAID: Route = { harness: "claude-code", provider: "claude-api", model: "haiku" };

const ok = (route: Route): RouteCandidate => ({ route, problem: null });
/** Each route's answer, by its model (opus, sonnet, haiku); ok when not named. */
const answers = (byModel: Partial<Record<string, RouteAvailability>>) => async (route: Route) =>
  byModel[route.model] ?? ({ kind: "ok" } as const);
const PAUSE: RouteAvailability = {
  kind: "skip",
  reason: "claude-sub quota is at its pause level (80% used), keeping the reserve",
  idle: "quota_reserve",
};
const CAP: RouteAvailability = {
  kind: "skip",
  reason: "no paid agent task: it would pass the daily cap",
  idle: "spend_cap",
};
const UNKNOWN: RouteAvailability = { kind: "unknown", reason: "quota reading is stale or missing" };

const providers = (
  on: Partial<Record<ProviderKey, boolean>>,
): Record<ProviderKey, ProviderRouting> => {
  const p = structuredClone(DEFAULT_ROUTING.providers);
  for (const [k, v] of Object.entries(on)) p[k as ProviderKey].enabled = v;
  return p;
};

describe("chooseRoute", () => {
  it("GivenTheFirstRoutesSubscriptionAtItsPauseLevel_WhenChoosing_ThenTheNextRouteAndWhy", async () => {
    const chosen = await chooseRoute([ok(OPUS), ok(SONNET)], answers({ opus: PAUSE }));
    expect(chosen).toEqual({ route: SONNET, skipped: [{ route: OPUS, reason: PAUSE.reason }] });
  });

  it("GivenEveryRouteAtItsReserve_WhenChoosing_ThenNoRouteAndQuotaReserve", async () => {
    const chosen = await chooseRoute(
      [ok(OPUS), ok(SONNET)],
      answers({ opus: PAUSE, sonnet: PAUSE }),
    );
    expect(chosen).toMatchObject({ route: null, idle: "quota_reserve" });
    expect(chosen.skipped.map((s) => s.route)).toEqual([OPUS, SONNET]);
  });

  it("GivenAReserveThenAPaidRouteAtItsCap_WhenChoosing_ThenTheFirstSkipsIdleReason", async () => {
    const chosen = await chooseRoute([ok(OPUS), ok(PAID)], answers({ opus: PAUSE, haiku: CAP }));
    expect(chosen).toMatchObject({ route: null, idle: "quota_reserve" });
  });

  it("GivenOnlyAPaidRouteAtItsCap_WhenChoosing_ThenNoRouteAndSpendCap", async () => {
    const chosen = await chooseRoute([ok(PAID)], answers({ haiku: CAP }));
    expect(chosen).toEqual({
      route: null,
      skipped: [{ route: PAID, reason: CAP.reason }],
      idle: "spend_cap",
    });
  });

  it("GivenAStaleReadingAndAnotherUsableRoute_WhenChoosing_ThenTheOtherRouteIsPreferred", async () => {
    const chosen = await chooseRoute([ok(OPUS), ok(SONNET)], answers({ opus: UNKNOWN }));
    expect(chosen.route).toEqual(SONNET);
    expect(chosen.skipped).toEqual([
      { route: OPUS, reason: `${UNKNOWN.reason}; preferred a route with room` },
    ]);
  });

  it("GivenOnlyUnknownReadings_WhenChoosing_ThenTheFirstRunsAsToday", async () => {
    const chosen = await chooseRoute(
      [ok(OPUS), ok(SONNET)],
      answers({ opus: UNKNOWN, sonnet: UNKNOWN }),
    );
    expect(chosen.route).toEqual(OPUS);
    expect(chosen.skipped.map((s) => s.route)).toEqual([SONNET]);
  });

  it("GivenAPaidRouteRefusedThenAnUnknownReading_WhenChoosing_ThenTheUnknownRouteRuns", async () => {
    const chosen = await chooseRoute([ok(PAID), ok(OPUS)], answers({ haiku: CAP, opus: UNKNOWN }));
    expect(chosen.route).toEqual(OPUS);
  });

  it("GivenAReserveThenAnUnknownReading_WhenChoosing_ThenItFailsClosedOnTheReserve", async () => {
    const chosen = await chooseRoute(
      [ok(OPUS), ok(SONNET)],
      answers({ opus: PAUSE, sonnet: UNKNOWN }),
    );
    expect(chosen).toMatchObject({ route: null, idle: "quota_reserve" });
    expect(chosen.skipped[1]).toEqual({
      route: SONNET,
      reason: `${UNKNOWN.reason}; not used past a reserve already reached`,
    });
  });

  it("GivenOnlyRoutingProblems_WhenChoosing_ThenNoRouteAndNoIdleReason", async () => {
    const chosen = await chooseRoute(
      [{ route: PAID, problem: "provider claude-api is off" }],
      answers({}),
    );
    expect(chosen).toEqual({
      route: null,
      skipped: [{ route: PAID, reason: "provider claude-api is off" }],
      idle: null,
    });
  });

  it("GivenAUsableFirstRoute_WhenChoosing_ThenLaterRoutesAreNotChecked", async () => {
    const check = vi.fn(answers({}));
    await chooseRoute([ok(OPUS), ok(PAID)], check);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("routeAvailability", () => {
  const all = providers({ "claude-api": true });

  it("GivenAPausedSubscription_WhenAsked_ThenSkippedAtTheReserveWithItsPauseLevel", async () => {
    const a = await routeAvailability({ "claude-sub": "pause" }, all, async () => null)(OPUS);
    expect(a).toEqual({
      kind: "skip",
      reason: "claude-sub quota is at its pause level (80% used), keeping the reserve",
      idle: "quota_reserve",
    });
  });

  it("GivenNoLevelForASubscription_WhenAsked_ThenUnknown", async () => {
    const a = await routeAvailability({}, all, async () => null)(SONNET);
    expect(a.kind).toBe("unknown");
  });

  it.each<QuotaLevel>(["ok", "warn"])("GivenASubscriptionAt%s_WhenAsked_ThenOk", async (level) => {
    const a = await routeAvailability({ "claude-sub": level }, all, async () => null)(OPUS);
    expect(a).toEqual({ kind: "ok" });
  });

  it("GivenAPaidRouteTheGateWouldRefuse_WhenAsked_ThenSkippedAtTheSpendCap", async () => {
    const a = await routeAvailability({}, all, async () => "no paid agent task: no price")(PAID);
    expect(a).toEqual({ kind: "skip", reason: "no paid agent task: no price", idle: "spend_cap" });
  });

  it("GivenAPaidRouteTheGateWouldAllow_WhenAsked_ThenOkAndNoQuotaIsRead", async () => {
    const a = await routeAvailability({ "claude-api": "pause" }, all, async () => null)(PAID);
    expect(a).toEqual({ kind: "ok" });
  });
});

describe("dispatchQuotaLevel", () => {
  it.each<QuotaLevel>(["ok", "warn", "pause", "unknown"])(
    "GivenOnlyClaudeSubOn_WhenItIs%s_ThenThatLevelAsBefore",
    (level) => {
      expect(dispatchQuotaLevel({ "claude-sub": level }, providers({}))).toBe(level);
    },
  );

  it("GivenClaudeSubPausedAndAPaidProviderOn_WhenAsked_ThenTheSpendGateDecidesPerTask", () => {
    const p = providers({ "claude-api": true });
    expect(dispatchQuotaLevel({ "claude-sub": "pause" }, p)).toBe("ok");
  });

  it("GivenEveryProviderOff_WhenAsked_ThenUnknown", () => {
    expect(dispatchQuotaLevel({}, providers({ "claude-sub": false }))).toBe("unknown");
  });
});

describe("subscriptionLevel", () => {
  const reading = (usedPct: number, takenAt = NOW): QuotaReading => ({
    provider: "claude-sub",
    window: "5h",
    usedPct,
    resetsAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
    source: "test",
    takenAt: takenAt.toISOString(),
    confidence: "high",
  });
  const claude = DEFAULT_ROUTING.providers["claude-sub"];

  it("GivenAFreshReadingAtThePauseLevel_WhenRead_ThenPause", () => {
    expect(subscriptionLevel("claude-sub", [reading(80)], claude, NOW)).toBe("pause");
  });

  it("GivenAReadingJustUnderThePauseLevel_WhenRead_ThenWarn", () => {
    expect(subscriptionLevel("claude-sub", [reading(79)], claude, NOW)).toBe("warn");
  });

  it("GivenAProjectPauseLevelOf60_WhenARead65_ThenPause", () => {
    const narrowed = { ...claude, warnPct: 50, pausePct: 60 };
    expect(subscriptionLevel("claude-sub", [reading(65)], narrowed, NOW)).toBe("pause");
  });

  it("GivenAReadingOlderThanSixHours_WhenRead_ThenUnknown", () => {
    const old = new Date(NOW.getTime() - 7 * 3_600_000);
    expect(subscriptionLevel("claude-sub", [reading(95, old)], claude, NOW)).toBe("unknown");
  });

  it("GivenOneFreshWindowWithRoomAndTheOtherNeverRead_WhenRead_ThenOk", () => {
    expect(subscriptionLevel("claude-sub", [reading(10)], claude, NOW)).toBe("ok");
  });

  it("GivenOneFreshWindowWithRoomAndTheOtherStale_WhenRead_ThenUnknown", () => {
    const old = new Date(NOW.getTime() - 7 * 3_600_000);
    const weekly = { ...reading(5, old), window: "weekly" as const };
    expect(subscriptionLevel("claude-sub", [reading(10), weekly], claude, NOW)).toBe("unknown");
  });

  it("GivenOneFreshWindowWithRoomAndTheOtherDiscarded_WhenRead_ThenUnknown", () => {
    const weekly = { ...reading(5), window: "weekly" as const, discarded: DISCARD };
    expect(subscriptionLevel("claude-sub", [reading(10), weekly], claude, NOW)).toBe("unknown");
  });

  it("GivenOneFreshWindowAtWarnAndTheOtherNeverRead_WhenRead_ThenWarn", () => {
    expect(subscriptionLevel("claude-sub", [reading(75)], claude, NOW)).toBe("warn");
  });

  it("GivenNoReadings_WhenRead_ThenUnknown", () => {
    expect(subscriptionLevel("claude-sub", [], claude, NOW)).toBe("unknown");
  });
});

describe("lowestThresholds", () => {
  const FALLBACK = { warnPct: 70, pausePct: 80 };
  const active = (p: ReturnType<typeof providers>) => ({
    providers: p,
    paused: false,
    buildEnabled: true,
  });

  it("GivenOneProjectNarrowingClaudeSub_WhenAsked_ThenItsLowerLevels", () => {
    const narrowed = providers({});
    narrowed["claude-sub"] = { ...narrowed["claude-sub"], warnPct: 50, pausePct: 60 };
    const routings = [active(providers({})), active(narrowed)];
    expect(lowestThresholds("claude-sub", routings, FALLBACK)).toEqual({
      warnPct: 50,
      pausePct: 60,
    });
  });

  it("GivenNoProjects_WhenAsked_ThenTheDefaults", () => {
    expect(lowestThresholds("claude-sub", [], FALLBACK)).toEqual(FALLBACK);
  });

  it("GivenAProjectWithClaudeSubOff_WhenAsked_ThenItsLevelsAreLeftOut", () => {
    const off = providers({});
    off["claude-sub"] = { ...off["claude-sub"], enabled: false, warnPct: 50, pausePct: 60 };
    const high = providers({});
    high["claude-sub"] = { ...high["claude-sub"], warnPct: 90, pausePct: 95 };
    const routings = [active(off), active(high)];
    expect(lowestThresholds("claude-sub", routings, FALLBACK)).toEqual({
      warnPct: 90,
      pausePct: 95,
    });
  });

  it("GivenALowerPausedProject_WhenAsked_ThenOnlyTheActiveOnesCountUnlessNoneIs", () => {
    const low = providers({});
    low["claude-sub"] = { ...low["claude-sub"], warnPct: 50, pausePct: 60 };
    const paused = { ...active(low), paused: true };
    const buildsOff = { ...active(low), buildEnabled: false };
    expect(
      lowestThresholds("claude-sub", [paused, buildsOff, active(providers({}))], FALLBACK),
    ).toEqual(FALLBACK);
    expect(lowestThresholds("claude-sub", [paused], FALLBACK)).toEqual({
      warnPct: 50,
      pausePct: 60,
    });
  });
});

describe("stopAllThresholds (AI-1497)", () => {
  const project = (pausePct: number, over: { paused?: boolean; buildEnabled?: boolean } = {}) => {
    const p = providers({});
    p["claude-sub"] = { ...p["claude-sub"], warnPct: pausePct - 10, pausePct };
    return { providers: p, paused: false, buildEnabled: true, ...over };
  };

  it("GivenTwoActiveProjects_WhenAsked_ThenTheHighestLevels", () => {
    expect(stopAllThresholds("claude-sub", [project(60), project(95)])).toEqual({
      warnPct: 85,
      pausePct: 95,
    });
  });

  it("GivenPausedBuildsOffAndClaudeSubOffProjects_WhenAsked_ThenOnlyTheActiveOneCounts", () => {
    const off = project(99);
    off.providers["claude-sub"] = { ...off.providers["claude-sub"], enabled: false };
    const projects = [
      project(99, { paused: true }),
      project(99, { buildEnabled: false }),
      off,
      project(60),
    ];
    expect(stopAllThresholds("claude-sub", projects)).toEqual({ warnPct: 50, pausePct: 60 });
  });

  it("GivenNoProjectThatCanStartWork_WhenAsked_ThenNone", () => {
    expect(stopAllThresholds("claude-sub", [project(60, { paused: true })])).toBeNull();
  });
});

describe("syncFixQuotaLevel (AI-1497)", () => {
  it("GivenClaudeApiOnToo_WhenClaudeSubIsAtItsPauseLevel_ThenPause", async () => {
    // Sync and fix starts take the first route with no quota fallback, so they must wait.
    const on = providers({});
    on["claude-api"] = { ...on["claude-api"], enabled: true };
    const store = new InMemoryQuotaStore();
    await store.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 80,
        resetsAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
        source: "test",
        takenAt: NOW.toISOString(),
        confidence: "high",
      },
    ]);
    const routing = { providers: on } as EffectiveRouting;
    expect(await syncFixQuotaLevel(store, routing, NOW)).toBe("pause");
  });
});

describe("quotaBrakeReached", () => {
  const routing = { providers: providers({}) } as EffectiveRouting;
  const reading = (usedPct: number): QuotaReading => ({
    provider: "claude-sub",
    window: "5h",
    usedPct,
    resetsAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
    source: "test",
    takenAt: NOW.toISOString(),
    confidence: "high",
  });
  const store = (usedPct: number) => ({ latest: async () => [reading(usedPct)] });

  it("GivenUseAt90Percent_WhenChecked_ThenTheBrakeIsOn", async () => {
    expect(await quotaBrakeReached(store(90), routing, NOW)).toBe(true);
  });

  it("GivenUseBelow90Percent_WhenChecked_ThenTheBrakeIsOff", async () => {
    expect(await quotaBrakeReached(store(89), routing, NOW)).toBe(false);
  });

  it("GivenNoQuotaStore_WhenChecked_ThenTheBrakeIsOff", async () => {
    expect(await quotaBrakeReached(null, routing, NOW)).toBe(false);
  });

  it("GivenAFailingRead_WhenChecked_ThenItThrows", async () => {
    const failing = {
      latest: async (): Promise<QuotaReading[]> => {
        throw new Error("read failed");
      },
    };
    await expect(quotaBrakeReached(failing, routing, NOW)).rejects.toThrow("read failed");
  });
});
