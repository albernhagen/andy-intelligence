import type { Run } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { capNeedsAndy, syncsOfPrInLastDay } from "./sync-cap";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const sync = (hoursAgo: number, status: Run["status"] = "succeeded") =>
  ({
    step: "sync",
    status,
    executor: { kind: "github-actions" },
    startedAt: NOW.toISOString(),
    syncRun: { pullRequest: "u" },
    createdAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
  }) as unknown as Run;

// AI-1460: a PR at the daily cap starts again on its own, so one day at it needs nobody.
describe("capNeedsAndy", () => {
  const twoDays = [1, 2, 3, 25, 26, 27].map((h) => sync(h));

  it("GivenTheCapUsedUpTwoDaysRunning_WhenAsked_ThenAndyIsNeeded", () => {
    expect(capNeedsAndy(twoDays, () => true, NOW)).toBe(true);
  });

  it("GivenOnlyTodayAtTheCapOrAnotherPr_WhenAsked_ThenNot", () => {
    expect(capNeedsAndy(twoDays.slice(0, 5), () => true, NOW)).toBe(false);
    expect(capNeedsAndy(twoDays, () => false, NOW)).toBe(false);
  });

  it("GivenAnUpdateStillRuns_WhenAsked_ThenNot", () => {
    expect(capNeedsAndy([sync(0, "running"), ...twoDays], () => true, NOW)).toBe(false);
  });
});

describe("syncsOfPrInLastDay", () => {
  it("GivenRunsOfTwoPrs_WhenCountedByPr_ThenOnlyThatPrsDispatchedRunsInTheDayCount", () => {
    const base = { step: "sync", executor: { repo: "r", ref: "x", externalId: "1" } } as const;
    const at = (h: number) => new Date(Date.parse("2026-11-10T12:00:00Z") - h * 3_600_000);
    const run = (over: object) =>
      ({
        ...base,
        syncRun: { pullRequest: "u1" },
        createdAt: at(1).toISOString(),
        ...over,
      }) as Run;
    const runs = [
      run({}),
      run({ createdAt: at(25).toISOString() }),
      run({ executor: null }),
      run({ syncRun: { pullRequest: "u2" } }),
    ];
    expect(syncsOfPrInLastDay(runs, "u1", at(0))).toBe(1);
  });
});
