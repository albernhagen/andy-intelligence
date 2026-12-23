import {
  InMemoryChangeRecordStore,
  InMemoryDashboardDayStore,
  InMemoryRunStore,
  InMemoryStageMoveStore,
  InMemoryWorkTracker,
  type ChangeRecord,
  type DashboardWeek,
  type StoredRunDay,
  type TicketEvent,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { DashboardReader, dashboardWindow } from "./dashboard";
import { DashboardRunDays, failedByCause } from "./dashboard-days";
import { factoryDirection, factoryTrend, recentImprovements } from "./dashboard-factory";
import { DashboardStageMoves } from "./dashboard-stage-moves";

const NOW = new Date("2026-11-12T12:00:00.000Z");
const WEEK_MS = 7 * 86_400_000;
const START = Date.parse(dashboardWindow(NOW, 12).from.toISOString());
const weekStart = (i: number) => new Date(START + i * WEEK_MS).toISOString();

const week = (i: number, over: Partial<DashboardWeek> = {}): DashboardWeek =>
  ({
    start: weekStart(i),
    end: weekStart(i + 1),
    ticketsByStage: {},
    leadTimeHours: { median: null, p90: null, count: 0 },
    reworks: 0,
    ciGreenFirstTry: { green: 0, known: 0, rate: null },
    reviewBlockers: 0,
    cost: { estimatedCostUsd: 0 },
    byStep: [],
    bySize: [],
    ...over,
  }) as DashboardWeek;

const day = (at: string, causes: Record<string, number>): StoredRunDay =>
  ({ day: at, failedByCause: causes }) as StoredRunDay;

const record = (id: string, mergedAt: string, over: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id,
  projectId: "ai",
  sourceProjectId: "ai",
  source: "platform_fix",
  configChangeId: null,
  ticketId: "t1",
  ticketKey: "AI-1",
  pullRequest: { repo: "o/r", number: 7 },
  signal: { kind: "failure_signature", signature: "timeout-0a1b2c3d" },
  mergedAt,
  before: { from: mergedAt, to: mergedAt, count: 4, total: 10, complete: true },
  after: null,
  dueAt: mergedAt,
  extended: false,
  verdict: null,
  decidedAt: null,
  ...over,
});

describe("factoryDirection (AI-942)", () => {
  it("GivenARisingRateWhereHigherIsBetter_WhenItsDirectionIsRead_ThenItIsBetter", () => {
    expect(factoryDirection([0.5, 0.5, 0.8, 0.8], "higher")).toBe("better");
  });

  it("GivenRisingReworkWhereLowerIsBetter_WhenItsDirectionIsRead_ThenItIsWorse", () => {
    expect(factoryDirection([1, 1, 3, 3], "lower")).toBe("worse");
  });

  it("GivenAMoveUnderTenPercent_WhenItsDirectionIsRead_ThenItIsFlat", () => {
    expect(factoryDirection([10, 10, 10.5, 10.5], "lower")).toBe("flat");
  });

  it("GivenAHalfWithNoValue_WhenItsDirectionIsRead_ThenItIsNull", () => {
    expect(factoryDirection([null, null, 1, 2], "lower")).toBeNull();
  });
});

describe("failedByCause (AI-942)", () => {
  it("GivenFailedAndSucceededTasks_WhenCounted_ThenOnlyFailedOnesCountByCause", () => {
    expect(
      failedByCause([
        { status: "failed", failure: { cause: "timeout", evidence: "", platform: false } },
        { status: "failed", failure: null },
        { status: "succeeded", failure: null },
      ]),
    ).toEqual({ timeout: 1, unknown: 1 });
  });
});

describe("factoryTrend (AI-942)", () => {
  it("GivenTwelveWeeks_WhenTheTrendIsBuilt_ThenEachFigureHasTwelveValuesAndADirection", () => {
    const weeks = Array.from({ length: 12 }, (_, i) =>
      week(i, {
        reworks: i < 6 ? 1 : 4,
        ciGreenFirstTry: { green: 0, known: 1, rate: i < 6 ? 0.5 : 0.9 },
        cost: { estimatedCostUsd: 10 } as DashboardWeek["cost"],
      }),
    );
    const done: TicketEvent = {
      id: "e1",
      ticketId: "t1",
      kind: "stage_changed",
      actor: "system",
      runId: null,
      body: null,
      data: { from: "ready_for_review", to: "done" },
      createdAt: new Date(START + 11 * WEEK_MS + 1000).toISOString(),
    };

    const trend = factoryTrend({
      weeks,
      to: NOW,
      runDays: [day(weekStart(10), { timeout: 2 }), day(weekStart(11), { timeout: 1, quota: 3 })],
      tickets: [{ id: "t1", type: "feature" }],
      ticketEvents: new Map([["t1", [done]]]),
      improvements: [],
    });

    const by = Object.fromEntries(trend.figures.map((f) => [f.figure, f]));
    expect(trend.weekStarts).toHaveLength(12);
    expect(by.reworks).toMatchObject({ direction: "worse" });
    expect(by.ciGreenFirstTry).toMatchObject({ direction: "better" });
    expect(by.failedTasks!.weeks.slice(-2)).toEqual([2, 4]);
    expect(by.costPerDone!.weeks.at(-1)).toBe(10);
    expect(by.costPerDone!.weeks[0]).toBeNull();
    expect(trend.failedByCause).toEqual([
      { cause: "quota", count: 3 },
      { cause: "timeout", count: 3 },
    ]);
  });

  it("GivenAFlatSeriesAndAnUnfinishedLastWeek_WhenTheTrendIsBuilt_ThenTheLastWeekIsLeftOutOfTheDirection", () => {
    // NOW is mid-week: week 11 has only a few days of reworks so far.
    const weeks = Array.from({ length: 12 }, (_, i) => week(i, { reworks: i === 11 ? 2 : 10 }));
    const trend = factoryTrend({
      weeks,
      to: NOW,
      runDays: [],
      tickets: [],
      ticketEvents: new Map(),
      improvements: [],
    });
    const reworks = trend.figures.find((f) => f.figure === "reworks");
    expect(reworks?.weeks.at(-1)).toBe(2);
    expect(reworks?.direction).toBe("flat");
  });

  it("GivenRecordsOldAndNew_WhenImprovementsAreListed_ThenOnlyTheLast60DaysShowNewestFirst", () => {
    const listed = recentImprovements(
      [
        record("fix-old", "2026-08-01T00:00:00.000Z"),
        record("fix-a", "2026-10-01T00:00:00.000Z", { verdict: "helped" }),
        record("fix-b", "2026-11-01T00:00:00.000Z"),
      ],
      NOW,
    );
    expect(listed.map((r) => r.id)).toEqual(["fix-b", "fix-a"]);
  });
});

describe("DashboardReader factory trend (AI-942)", () => {
  const setup = async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    const ai = await tracker.createProject({ name: "AI", key: "AI" });
    const bb = await tracker.createProject({ name: "BB", key: "BB" });
    const store = new InMemoryChangeRecordStore();
    const merged = new Date(Date.now() - 86_400_000).toISOString();
    await store.create(record("fix-own", merged, { projectId: ai.id, sourceProjectId: ai.id }));
    // A platform fix filed in AI that measures BB.
    await store.create(record("fix-bb", merged, { projectId: bb.id, sourceProjectId: ai.id }));
    const reader = new DashboardReader(
      tracker,
      new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
      new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
      undefined,
      { changeRecords: store },
    );
    return { reader, ai, bb };
  };
  const window = () => dashboardWindow(new Date(Date.now() + 1000), 2);

  it("GivenAProject_WhenItsDashboardIsRead_ThenTheTrendCoversTwelveWeeksAndListsItsOwnImprovements", async () => {
    const { reader, ai } = await setup();

    const dash = await reader.project(ai.id, window());

    expect(dash.weeks).toHaveLength(2);
    expect(dash.factory!.weekStarts).toHaveLength(12);
    expect(dash.factory!.improvements.map((r) => r.id)).toEqual(["fix-own"]);
  });

  it("GivenAMeasuredProjectTheCallerMayNotRead_WhenAllIsRead_ThenItsImprovementIsLeftOut", async () => {
    const { reader, bb } = await setup();

    const all = await reader.all(window(), (id) => Promise.resolve(id !== bb.id), "user:a");
    const both = await reader.all(window(), () => Promise.resolve(true), "user:b");

    expect(all.factory!.improvements.map((r) => r.id)).toEqual(["fix-own"]);
    expect(both.factory!.improvements.map((r) => r.id).sort()).toEqual(["fix-bb", "fix-own"]);
    expect(all.projects.every((p) => p.factory === null)).toBe(true);
  });
});
