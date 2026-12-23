import {
  InMemoryDashboardDayStore,
  InMemoryPrOutcomeStore,
  InMemoryRunStore,
  type Run,
  type RunStore,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DAY_MS,
  DashboardRunDays,
  FILL_RETRY_MS,
  MAX_DAY_FILLS,
  MAX_DAY_RUNS,
  recordDaysOnRunEnd,
  sumRunDays,
  dayStartOf,
} from "./dashboard-days";

/** AI-624, ADR-0227: stored agent-task figures per project and UTC day. */

const D1 = "2026-12-01T00:00:00.000Z";
const D2 = "2026-12-02T00:00:00.000Z";
const USAGE = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turns: 3,
  wallMs: 1,
};

const tickets: Ticket[] = [{ id: "t1", size: "M" } as Ticket];

async function setup(now = () => new Date("2026-12-08T12:00:00.000Z")) {
  const store = new InMemoryDashboardDayStore();
  const runs = new InMemoryRunStore();
  const days = new DashboardRunDays(store, runs, () => Promise.resolve(tickets), now);
  const wrapped = recordDaysOnRunEnd(runs, days);
  return { store, runs, days, wrapped };
}

async function endRun(runs: RunStore, endedAt: string, costUsd: number | null = 1): Promise<Run> {
  const r = await runs.create({
    projectId: "ai",
    ticketId: "t1",
    step: "build",
    route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
    tier: null,
  });
  return runs.update(r.id, { status: "succeeded", endedAt, costUsd, usage: USAGE }, ["queued"]);
}

describe("dayStartOf", () => {
  it("GivenALateTime_WhenItsDayIsFound_ThenMidnightUtc", () => {
    expect(dayStartOf("2026-12-01T23:59:59.000Z")).toBe(D1);
    expect(dayStartOf(D2)).toBe(D2);
  });
});

describe("DashboardRunDays (AI-624)", () => {
  it("GivenADayRead_WhenAnotherTaskEndsThatDay_ThenTheDayIsMarkedDirtyAndTheNextReadRebuildsIt", async () => {
    const { store, wrapped, days } = await setup();
    await endRun(wrapped, "2026-12-01T10:00:00.000Z", 2);
    const first = await days.forDays("ai", new Date(D1), new Date(D1));
    expect(first.days[0]).toMatchObject({ cost: { runs: 1, estimatedCostUsd: 2 }, dirtyAt: null });

    await endRun(wrapped, "2026-12-01T11:00:00.000Z", null);
    expect((await store.list("ai", [D1]))[0]!.dirtyAt).not.toBeNull();

    const [record] = (await days.forDays("ai", new Date(D1), new Date(D1))).days;
    expect(record).toMatchObject({
      projectId: "ai",
      day: D1,
      complete: true,
      dirtyAt: null,
      cost: { runs: 2, unknownCostRuns: 1, priceUnknownRuns: 1, estimatedCostUsd: 2 },
    });
    expect(record!.bySize.find((s) => s.size === "M")!.runs).toBe(2);
    expect(record!.expensiveRuns.map((r) => r.costUsd)).toEqual([2]);
  });

  it("GivenAMergedAgentPr_WhenTheGateMarksItReverted_ThenTheDayCountsTheRevert", async () => {
    const { wrapped, days } = await setup();
    const run = await endRun(wrapped, "2026-12-01T10:00:00.000Z");
    await wrapped.update(run.id, { outcome: "merged_clean" }, ["succeeded"]);
    await days.forDays("ai", new Date(D1), new Date(D1));

    // AI-1067: a revert writes only the outcome; it must still mark the day dirty.
    await wrapped.update(run.id, { outcome: "reverted" }, ["succeeded"]);

    const [record] = (await days.forDays("ai", new Date(D1), new Date(D1))).days;
    expect(record!.outcomes).toMatchObject({ reverts: 1 });
  });

  it("GivenADayStoredBeforeOutcomes_WhenRead_ThenItIsRebuiltWithOutcomesAndIncompleteUntilThen", async () => {
    const { store, runs, days } = await setup();
    const run = await endRun(runs, "2026-12-01T10:00:00.000Z");
    await runs.update(run.id, { outcome: "reverted" }, ["succeeded"]);
    const to = new Date(Date.parse(D1) + MAX_DAY_FILLS * DAY_MS);
    await days.forDays("ai", new Date(D1), to);
    expect((await days.forDays("ai", new Date(D1), to)).complete).toBe(true);
    // AI-1067: records written before outcomes were summed have none.
    const all = Array.from({ length: MAX_DAY_FILLS + 1 }, (_, i) =>
      new Date(Date.parse(D1) + i * DAY_MS).toISOString(),
    );
    for (const record of await store.list("ai", all)) {
      await store.put({ ...record, outcomes: null });
    }
    expect((await store.list("ai", [D1]))[0]!.outcomes).toBeNull();

    // One more day than a read rebuilds: the oldest (D1) stays without outcomes.
    const capped = await days.forDays("ai", new Date(D1), to);
    expect(capped.complete).toBe(false);
    expect((await store.list("ai", [D1]))[0]!.outcomes).toBeNull();

    const next = await days.forDays("ai", new Date(D1), to);
    expect(next.complete).toBe(true);
    expect(next.days.find((d) => d.day === D1)!.outcomes).toMatchObject({ reverts: 1 });
  });

  it("GivenAnEndedTaskGetsItsMetricsLater_WhenTheGateWritesThem_ThenTheDayCountsThem", async () => {
    const { wrapped, days } = await setup();
    const run = await endRun(wrapped, "2026-12-01T10:00:00.000Z");
    await days.forDays("ai", new Date(D1), new Date(D1));
    await wrapped.update(
      run.id,
      {
        metrics: {
          ciGreenFirstTry: false,
          reviewFailures: [],
          reviewBlockers: 2,
          andyCommits: null,
          reworks: null,
          costEstimateUsd: null,
        },
      },
      ["succeeded"],
    );

    const [record] = (await days.forDays("ai", new Date(D1), new Date(D1))).days;
    expect(record).toMatchObject({ ciGreenFirstTry: { green: 0, known: 1 }, reviewBlockers: 2 });
  });

  it("GivenMoreStaleDaysThanOneReadRebuilds_WhenRead_ThenTheNewestAreRebuiltAndItSaysIncomplete", async () => {
    const { runs, days } = await setup();
    const listed = vi.spyOn(runs, "listEndedBetween");
    const to = new Date(Date.parse(D1) + (MAX_DAY_FILLS + 4) * DAY_MS);

    const first = await days.forDays("ai", new Date(D1), to);
    expect(first.complete).toBe(false);
    expect(listed).toHaveBeenCalledTimes(MAX_DAY_FILLS);
    expect(first.days.map((d) => d.day)).toContain(to.toISOString());
    expect(first.days.map((d) => d.day)).not.toContain(D1);

    const second = await days.forDays("ai", new Date(D1), to);
    expect(second.complete).toBe(true);
  });

  it("GivenLinkedPrsMergedThatDay_WhenRebuilt_ThenCiGreenAndReviewBlockersCountThePrs", async () => {
    const store = new InMemoryDashboardDayStore();
    const runs = new InMemoryRunStore();
    const prs = new InMemoryPrOutcomeStore();
    const days = new DashboardRunDays(store, runs, () => Promise.resolve(tickets), undefined, prs);
    await prs.noteFailure("ai", "o/r", 1, { ci: true, review: "security-review@a" });
    await prs.markMerged("ai", "o/r", 1, "2026-12-01T09:00:00.000Z", "AI-1");
    await prs.markMerged("ai", "o/r", 2, "2026-12-01T10:00:00.000Z", "AI-2");
    await prs.markMerged("ai", "o/r", 3, "2026-12-01T11:00:00.000Z", null);
    await endRun(runs, "2026-12-01T10:00:00.000Z");

    const [record] = (await days.forDays("ai", new Date(D1), new Date(D1))).days;
    expect(record).toMatchObject({ ciGreenFirstTry: { green: 1, known: 2 }, reviewBlockers: 1 });
  });

  it("GivenTwoReadersAtOnce_WhenADayIsMissing_ThenItIsRebuiltOnce", async () => {
    const { runs, days } = await setup();
    const listed = vi.spyOn(runs, "listEndedBetween");
    await Promise.all([
      days.forDays("ai", new Date(D1), new Date(D1)),
      days.forDays("ai", new Date(D1), new Date(D1)),
    ]);
    expect(listed).toHaveBeenCalledTimes(1);
  });

  it("GivenARebuildFailed_WhenReadWithinAMinute_ThenNothingIsRebuiltUntilTheMinuteIsUp", async () => {
    let now = Date.parse("2026-12-08T12:00:00.000Z");
    const { runs, days } = await setup(() => new Date(now));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const listed = vi.spyOn(runs, "listEndedBetween").mockRejectedValueOnce(new Error("down"));

    expect((await days.forDays("ai", new Date(D1), new Date(D1))).complete).toBe(false);
    now += FILL_RETRY_MS - 1;
    await days.forDays("ai", new Date(D1), new Date(D1));
    expect(listed).toHaveBeenCalledTimes(1);
    now += 1;
    expect((await days.forDays("ai", new Date(D1), new Date(D1))).complete).toBe(true);
  });

  it("GivenATaskStillRunning_WhenItIsUpdated_ThenNoDayIsMarked", async () => {
    const { store, wrapped } = await setup();
    const r = await wrapped.create({
      projectId: "ai",
      ticketId: "t1",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
    });
    const mark = vi.spyOn(store, "markDirty");
    await wrapped.update(r.id, { status: "running" }, ["queued"]);
    expect(mark).not.toHaveBeenCalled();
  });

  it("GivenDaysWithNoRecord_WhenReadForADashboard_ThenEachIsBuiltOnceAndStored", async () => {
    const { store, runs, days } = await setup();
    await endRun(runs, "2026-12-01T10:00:00.000Z", 3);
    const listed = vi.spyOn(runs, "listEndedBetween");

    const first = await days.forDays("ai", new Date(D1), new Date("2026-12-02T09:00:00.000Z"));
    expect(first.complete).toBe(true);
    expect(sumRunDays(first.days).cost.estimatedCostUsd).toBe(3);
    expect(listed).toHaveBeenCalledTimes(2);
    expect(await store.list("ai", [D1, D2])).toHaveLength(2);

    await days.forDays("ai", new Date(D1), new Date("2026-12-02T09:00:00.000Z"));
    expect(listed).toHaveBeenCalledTimes(2);
  });

  it("GivenChatTurnsEndedOnTheirOutputCap_WhenRead_ThenEachStepCountsThem", async () => {
    const { runs, days } = await setup();
    const chatTurn = async (stoppedAtCap: boolean | null) => {
      const r = await runs.create({
        projectId: "ai",
        ticketId: null,
        step: "epic-chat",
        route: { harness: "direct", provider: "claude-api", model: "claude-opus-5-5" },
        tier: null,
      });
      await runs.update(
        r.id,
        { status: "succeeded", endedAt: "2026-12-01T10:00:00.000Z", usage: USAGE, stoppedAtCap },
        ["queued"],
      );
    };
    await chatTurn(true);
    await chatTurn(false);
    await chatTurn(null);

    const read = await days.forDays("ai", new Date(D1), new Date("2026-12-01T23:00:00.000Z"));
    const sum = sumRunDays(read.days);
    expect(sum.cost.cappedTurns).toBe(1);
    expect(sum.byStep.find((s) => s.step === "epic-chat")).toMatchObject({
      runs: 3,
      cappedTurns: 1,
    });
  });

  it("GivenFiveThousandTasksInAWindow_WhenRead_ThenEveryFigureIsComplete", async () => {
    const { runs, days } = await setup();
    const ended = Array.from({ length: 5_000 }, (_, i) => ({
      ...({} as Run),
      id: `r${i}`,
      projectId: "ai",
      ticketId: "t1",
      step: "build" as const,
      status: "succeeded" as const,
      endedAt: new Date(Date.parse(D1) + (i % 13) * 3_600_000 * 24 + i).toISOString(),
      costUsd: 0.01,
      costIsEstimate: true,
      usage: USAGE,
      quotaDelta: null,
      metrics: null,
      verifyTicketIds: [],
    }));
    vi.spyOn(runs, "listEndedBetween").mockImplementation(async (_p, from, to, limit) => {
      const inWeek = ended.filter((r) => r.endedAt >= from && r.endedAt <= to);
      return { runs: inWeek.slice(0, limit), complete: inWeek.length <= limit };
    });

    const read = await days.forDays("ai", new Date(D1), new Date("2026-12-14T00:00:00.000Z"));
    expect(read.complete).toBe(true);
    expect(sumRunDays(read.days).cost.runs).toBe(5_000);
  });

  it("GivenADayWithMoreTasksThanOneReadTakes_WhenBuilt_ThenItSaysIncomplete", async () => {
    const { runs, days } = await setup();
    vi.spyOn(runs, "listEndedBetween").mockResolvedValue({ runs: [], complete: false });

    const read = await days.forDays("ai", new Date(D1), new Date(D1));
    expect(read.complete).toBe(false);
    expect(read.days[0]!.complete).toBe(false);
    expect(MAX_DAY_RUNS).toBeGreaterThan(500);
  });

  it("GivenTheStoresFail_WhenADayIsMarkedOrRebuilt_ThenNothingThrowsAndTheReadSaysIncomplete", async () => {
    const { store, runs, days } = await setup();
    vi.spyOn(runs, "listEndedBetween").mockRejectedValue(new Error("down"));
    vi.spyOn(store, "markDirty").mockRejectedValue(new Error("down"));
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(days.record({ id: "r1", projectId: "ai", endedAt: D1 })).resolves.toBe(undefined);
    expect(await days.forDays("ai", new Date(D1), new Date(D1))).toEqual({
      days: [],
      complete: false,
    });
  });

  it("GivenATaskWithNoEndTime_WhenRecorded_ThenNothingIsRead", async () => {
    const { runs, days } = await setup();
    const listed = vi.spyOn(runs, "listEndedBetween");
    await days.record({ id: "r1", projectId: "ai", endedAt: null });
    expect(listed).not.toHaveBeenCalled();
  });
});
