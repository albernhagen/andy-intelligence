import type { Run, Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { stallOf } from "./stalls";
import {
  capNeedsAndy,
  MAX_SYNC_RUNS_PER_PR_PER_DAY,
  syncsInLastDay,
  syncsOfPrInLastDay,
  waitsForSyncCap,
} from "./sync-cap";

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

/** A day's worth of updates up to the cap, newest first, from `fromHoursAgo`. */
const capFrom = (fromHoursAgo: number) =>
  Array.from({ length: MAX_SYNC_RUNS_PER_PR_PER_DAY }, (_, i) => sync(fromHoursAgo + i));

// AI-1499: the platform's own failures don't use up a PR's updates, once per head.
describe("the daily cap's count", () => {
  const failed = (hoursAgo: number, headSha: string, platform = true) =>
    ({
      ...sync(hoursAgo, "failed"),
      syncRun: { pullRequest: "u", buildRunId: "b1", headSha },
      failure: { cause: "sandbox_blocked", evidence: "e", platform },
    }) as unknown as Run;
  const counts = (runs: Run[]) => [
    syncsInLastDay(runs, "b1", NOW),
    syncsOfPrInLastDay(runs, "u", NOW),
  ];

  it("GivenOnePlatformFailureOnEachHead_WhenCounted_ThenNoneCounts", () => {
    expect(counts([failed(1, "b"), failed(2, "a")])).toEqual([0, 0]);
  });

  it("GivenRepeatedPlatformFailuresOnAHead_WhenCounted_ThenOnlyTheFirstIsLeftOut", () => {
    expect(counts([failed(1, "a"), failed(2, "a"), failed(3, "a")])).toEqual([2, 2]);
    // The first one ages out of the day; the repeat still counts.
    expect(counts([failed(1, "a"), failed(25, "a")])).toEqual([1, 1]);
  });

  it("GivenAFailureThatIsNotThePlatforms_WhenCounted_ThenItCounts", () => {
    expect(counts([failed(1, "a", false)])).toEqual([1, 1]);
  });

  it("GivenAPlatformFailureTheDayBefore_WhenAskedIfAndyIsNeeded_ThenItIsNotCounted", () => {
    const own = capFrom(25).map((r) => ({
      ...r,
      syncRun: { pullRequest: "u", buildRunId: "b1", headSha: "a" },
    })) as unknown as Run[];
    const before = [...own.slice(1), failed(40, "z")];
    expect(capNeedsAndy([...capFrom(1), ...before], () => true, NOW)).toBe(false);
  });
});

// AI-1460: a PR at the daily cap starts again on its own, so one day at it needs nobody.
describe("capNeedsAndy", () => {
  const twoDays = [...capFrom(1), ...capFrom(25)];

  it("GivenTheCapUsedUpTwoDaysRunning_WhenAsked_ThenAndyIsNeeded", () => {
    expect(capNeedsAndy(twoDays, () => true, NOW)).toBe(true);
  });

  it("GivenOnlyTodayAtTheCapOrAnotherPr_WhenAsked_ThenNot", () => {
    expect(capNeedsAndy(twoDays.slice(0, -1), () => true, NOW)).toBe(false);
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

// AI-1460: the wait ends on its own, so the stall repair must not flag it or file a fix.
describe("waitsForSyncCap", () => {
  const own = (r: Run, buildRunId: string | null) =>
    ({ ...r, links: {}, syncRun: { pullRequest: "u", buildRunId } }) as unknown as Run;
  const build = (waiting: string | null) =>
    ({
      id: "b1",
      step: "build",
      status: "succeeded",
      links: { pullRequest: "https://github.com/a/b/pull/7" },
      prSync: { waiting },
      createdAt: new Date(NOW.getTime() - 30 * 3_600_000).toISOString(),
      startedAt: null,
      endedAt: null,
    }) as unknown as Run;
  const today = capFrom(3);
  const both = [...today, ...capFrom(25)];

  it("GivenAnAgentPr_WhenAtTheCap_ThenItWaitsTheFirstDayOnly", () => {
    const runs = (list: Run[], waiting: string | null = "daily_cap") => [
      ...list.map((r) => own(r, "b1")),
      build(waiting),
    ];
    expect(waitsForSyncCap(runs(today), NOW)).toBe(true);
    expect(waitsForSyncCap(runs(today, "global_cap"), NOW)).toBe(true);
    expect(waitsForSyncCap(runs(today, null), NOW)).toBe(false);
    expect(waitsForSyncCap(runs(today.slice(1)), NOW)).toBe(false);
    expect(waitsForSyncCap(runs(both), NOW)).toBe(false);
  });

  it("GivenASessionPr_WhenAtTheCap_ThenItWaitsTheFirstDayOnly", () => {
    const runs = (list: Run[]) => list.map((r) => own(r, null));
    expect(waitsForSyncCap(runs(today), NOW)).toBe(true);
    expect(waitsForSyncCap(runs(both), NOW)).toBe(false);
    expect(waitsForSyncCap([], NOW)).toBe(false);
  });

  it("GivenAPrAtTheCap_WhenTheStallCheckJudgesIt_ThenItIsNoStallUntilTheSecondDay", () => {
    const ticket = {
      id: "t1",
      key: "AI-1",
      stage: "ready_for_review",
      updatedAt: "2026-12-30T00:00:00.000Z",
    } as Ticket;
    const runs = (list: Run[]) => [
      ...list.map((r) => ({ ...own(r, "b1"), startedAt: null, endedAt: null })),
      build("daily_cap"),
    ];
    expect(stallOf(ticket, runs(today), NOW)).toBeNull();
    expect(stallOf(ticket, runs(both), NOW)).toMatchObject({ ticketKey: "AI-1" });
  });
});
