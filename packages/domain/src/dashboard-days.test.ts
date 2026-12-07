import {
  InMemoryDashboardDayStore,
  InMemoryRunStore,
  type Run,
  type RunStore,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DashboardRunDays,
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
  it("GivenATaskEnds_WhenTheRunStoreIsWrapped_ThenItsDayIsRewrittenFromTheDaysTasks", async () => {
    const { store, wrapped } = await setup();
    await endRun(wrapped, "2026-12-01T10:00:00.000Z", 2);
    await endRun(wrapped, "2026-12-01T11:00:00.000Z", null);

    const [record] = await store.list("ai", [D1]);
    expect(record).toMatchObject({
      projectId: "ai",
      day: D1,
      complete: true,
      cost: { runs: 2, unknownCostRuns: 1, priceUnknownRuns: 1, estimatedCostUsd: 2 },
    });
    expect(record!.bySize.find((s) => s.size === "M")!.runs).toBe(2);
    expect(record!.expensiveRuns.map((r) => r.costUsd)).toEqual([2]);
  });

  it("GivenAnEndedTaskGetsItsMetricsLater_WhenTheGateWritesThem_ThenTheWeekCountsThem", async () => {
    const { store, wrapped } = await setup();
    const run = await endRun(wrapped, "2026-12-01T10:00:00.000Z");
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

    const [record] = await store.list("ai", [D1]);
    expect(record).toMatchObject({ ciGreenFirstTry: { green: 0, known: 1 }, reviewBlockers: 2 });
  });

  it("GivenATaskStillRunning_WhenItIsUpdated_ThenNoWeekIsWritten", async () => {
    const { store, wrapped } = await setup();
    const r = await wrapped.create({
      projectId: "ai",
      ticketId: "t1",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
    });
    const put = vi.spyOn(store, "put");
    await wrapped.update(r.id, { status: "running" }, ["queued"]);
    expect(put).not.toHaveBeenCalled();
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

  it("GivenTheRunStoreFails_WhenAWeekIsRecordedOrBuilt_ThenNothingThrowsAndTheReadSaysIncomplete", async () => {
    const { runs, days } = await setup();
    vi.spyOn(runs, "listEndedBetween").mockRejectedValue(new Error("down"));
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
