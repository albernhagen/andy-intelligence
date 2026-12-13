import { InMemoryRunStore, NO_COST, type QuotaReading, type Run } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  costTotals,
  estimateCostUsd,
  quotaDelta,
  runCost,
  sumCostTotals,
  ticketCost,
} from "./cost";

const usage = {
  inputTokens: 1_000_000,
  outputTokens: 100_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 100_000,
  turns: 4,
  wallMs: 60_000,
};
const reading = (window: "5h" | "weekly", usedPct: number, over = {}): QuotaReading => ({
  provider: "claude-sub",
  window,
  usedPct,
  resetsAt: "2026-11-09T20:00:00.000Z",
  source: "test",
  takenAt: "2026-11-09T12:00:00.000Z",
  confidence: "high",
  ...over,
});

describe("estimateCostUsd", () => {
  it("GivenAKnownModel_WhenEstimated_ThenEveryTokenKindIsPriced", () => {
    expect(estimateCostUsd("sonnet", usage)).toBe(3.35);
    expect(estimateCostUsd("claude-opus-5-5", usage)).toBe(6.7);
  });

  it("GivenFable_WhenEstimated_ThenTheAliasIsFable52AndFable51KeepsItsPrice", () => {
    expect(estimateCostUsd("fable", usage)).toBe(13.2);
    expect(estimateCostUsd("claude-fable-5-2", usage)).toBe(13.2);
    expect(estimateCostUsd("claude-fable-5-1", usage)).toBe(16.5);
  });

  it("GivenAnUnknownOrInheritedName_WhenEstimated_ThenNull", () => {
    expect(estimateCostUsd("gpt-x", usage)).toBeNull();
    expect(estimateCostUsd("constructor", usage)).toBeNull();
  });
});

describe("runCost", () => {
  it("GivenASubscriptionRunWithUsage_WhenCosted_ThenTheRateTableEstimate", () => {
    expect(runCost("sonnet", "subscription", usage, 9)).toEqual({
      costUsd: 3.35,
      costIsEstimate: true,
    });
  });

  it("GivenASubscriptionRunWithoutUsage_WhenCosted_ThenUnknownEvenWithAFigure", () => {
    expect(runCost("sonnet", "subscription", null, 9).costUsd).toBeNull();
  });

  it("GivenAModelNotInTheTable_WhenCosted_ThenTheReportedFigureAsAnEstimate", () => {
    expect(runCost("new-model", "subscription", usage, 0.5)).toEqual({
      costUsd: 0.5,
      costIsEstimate: true,
    });
  });

  it("GivenPayPerUseWithAReportedAmount_WhenCosted_ThenItIsActual", () => {
    expect(runCost("x", "pay_per_use", null, 2)).toEqual({ costUsd: 2, costIsEstimate: false });
  });
});

describe("quotaDelta", () => {
  it("GivenReadingsInTheSameWindows_WhenCompared_ThenTheDifference", () => {
    expect(
      quotaDelta(
        [reading("5h", 10), reading("weekly", 20)],
        [reading("5h", 13.5), reading("weekly", 20.2)],
      ),
    ).toEqual({ "5h": 3.5, weekly: 0.2 });
  });

  it("GivenAWindowThatResetBetweenReadings_WhenCompared_ThenThatWindowIsUnknown", () => {
    const after = { takenAt: "2026-11-09T21:00:00.000Z" };
    expect(
      quotaDelta(
        [reading("5h", 90), reading("weekly", 20, { resetsAt: "2026-11-12T00:00:00.000Z" })],
        [reading("5h", 5, after), reading("weekly", 22, after)],
      ),
    ).toEqual({ "5h": null, weekly: 2 });
  });

  it("GivenUsageThatDropped_WhenCompared_ThenUnknown", () => {
    expect(quotaDelta([reading("5h", 50)], [reading("5h", 40)])).toBeNull();
  });

  it("GivenNoEarlierReading_WhenCompared_ThenNull", () => {
    expect(quotaDelta([], [reading("5h", 40)])).toBeNull();
  });
});

describe("ticketCost", () => {
  const make = async (patches: Partial<Run>[]) => {
    const store = new InMemoryRunStore();
    return Promise.all(
      patches.map(async (patch) => {
        const run = await store.create({
          projectId: "ai",
          ticketId: "t1",
          step: "refine",
          route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
          tier: null,
          deadline: null,
          prompt: "p",
          maxTurns: 1,
        });
        return store.update(run.id, patch, ["queued"]);
      }),
    );
  };

  it("GivenFinishedAndActiveRuns_WhenTotalled_ThenUnknownIsCountedNotPricedAsZero", async () => {
    const runs = await make([
      { status: "succeeded", costUsd: 1.5, quotaDelta: { "5h": 2, weekly: null } },
      { status: "failed", costUsd: 0.25, quotaDelta: { "5h": 1.5, weekly: null } },
      { status: "failed", costUsd: null },
      { status: "running", costUsd: null },
    ]);
    expect(ticketCost(runs)).toEqual({
      paidCostUsd: 0,
      subscriptionCostUsd: 1.75,
      estimatedCostUsd: 1.75,
      tokensIn: 0,
      tokensOut: 0,
      quotaDelta: { "5h": 3.5, weekly: null },
      completedRuns: 3,
      unknownRuns: 1,
    });
  });

  it("GivenNoRuns_WhenTotalled_ThenZeros", () => {
    expect(ticketCost([])).toEqual({
      ...NO_COST,
      estimatedCostUsd: 0,
      quotaDelta: { "5h": null, weekly: null },
    });
  });
});

describe("costTotals (AI-455)", () => {
  const run = (provider: Run["route"]["provider"], over: Partial<Run> = {}) =>
    ({
      status: "succeeded",
      route: { harness: "claude-code", provider, model: "sonnet" },
      costUsd: null,
      usage: null,
      ...over,
    }) as Run;

  it("GivenPaidAndSubscriptionRuns_WhenTotalled_ThenEachCostLandsOnItsOwnSideAndTokensSum", () => {
    const totals = costTotals([
      run("claude-api", { costUsd: 0.4, usage }),
      run("claude-api", { costUsd: 0.1 }),
      run("claude-sub", { costUsd: 2.5, usage }),
      run("claude-sub", { costUsd: 0.25 }),
    ]);

    expect(totals).toEqual({
      paidCostUsd: 0.5,
      subscriptionCostUsd: 2.75,
      tokensIn: 4_200_000,
      tokensOut: 200_000,
      completedRuns: 4,
      unknownRuns: 0,
    });
  });

  it("GivenARunWithNoCost_WhenTotalled_ThenItCountsAsUnknownAndAddsNoMoney", () => {
    const totals = costTotals([run("claude-api"), run("claude-sub", { costUsd: 1 })]);

    expect(totals).toMatchObject({ paidCostUsd: 0, subscriptionCostUsd: 1, unknownRuns: 1 });
  });

  it("GivenAnActiveRun_WhenTotalled_ThenItIsNotCounted", () => {
    const totals = costTotals([
      run("claude-api", { status: "running", costUsd: 5, usage }),
      run("claude-api", { status: "queued" }),
    ]);

    expect(totals).toEqual(NO_COST);
  });

  it("GivenSeveralTotals_WhenSummed_ThenEveryFieldAddsAndMoneyIsRounded", () => {
    const a = { ...NO_COST, paidCostUsd: 0.1, tokensIn: 5, completedRuns: 1 };
    const b = {
      ...NO_COST,
      paidCostUsd: 0.2,
      subscriptionCostUsd: 1,
      tokensOut: 7,
      unknownRuns: 2,
    };

    expect(sumCostTotals([a, b])).toEqual({
      paidCostUsd: 0.3,
      subscriptionCostUsd: 1,
      tokensIn: 5,
      tokensOut: 7,
      completedRuns: 1,
      unknownRuns: 2,
    });
    expect(sumCostTotals([])).toEqual(NO_COST);
  });
});
