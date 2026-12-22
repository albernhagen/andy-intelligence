import {
  InMemoryCodeHostCallDayStore,
  InMemoryDashboardDayStore,
  InMemoryRunStore,
  InMemoryStageMoveStore,
  InMemoryWorkTracker,
  type DashboardUsageDay,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { DashboardReader, dashboardWindow } from "./dashboard";
import { DashboardRunDays, agentMinutes } from "./dashboard-days";
import { DashboardStageMoves } from "./dashboard-stage-moves";
import { sumUsage, usageDays, usageFigures } from "./dashboard-usage";

/** AI-1060: GitHub calls and agent task minutes per project per day on Insights. */

const NOW = new Date("2026-12-22T15:00:00.000Z");
const TODAY = "2026-12-22T00:00:00.000Z";
const LAST_WEEK = "2026-12-15T00:00:00.000Z";

describe("usage figures (AI-1060)", () => {
  it("GivenNow_WhenTheDaysAreListed_ThenTheLast14UtcDaysOldestFirst", () => {
    const days = usageDays(NOW);
    expect(days).toHaveLength(14);
    expect(days[0]).toBe("2026-12-09T00:00:00.000Z");
    expect(days.at(-1)).toBe(TODAY);
  });

  it("GivenTasks_WhenTheirMinutesAreSummed_ThenStartToEndAndNoStartAddsNone", () => {
    expect(
      agentMinutes([
        { startedAt: "2026-12-22T09:00:00.000Z", endedAt: "2026-12-22T09:30:00.000Z" },
        { startedAt: "2026-12-22T10:00:00.000Z", endedAt: "2026-12-22T10:00:06.000Z" },
        { startedAt: null, endedAt: "2026-12-22T11:00:00.000Z" },
      ]),
    ).toBe(30.1);
  });

  it("GivenRecordsForSomeDays_WhenFigured_ThenEveryDayHasAnEntryZeroWhereNone", () => {
    const usage = usageFigures(
      [LAST_WEEK, TODAY],
      [
        { day: TODAY, agentMinutes: 12.5 },
        { day: LAST_WEEK, agentMinutes: null },
      ],
      [{ day: TODAY, calls: 40 }],
    );
    expect(usage).toEqual([
      { day: LAST_WEEK, codeHostCalls: 0, agentMinutes: 0 },
      { day: TODAY, codeHostCalls: 40, agentMinutes: 12.5 },
    ]);
  });

  it("GivenTwoProjects_WhenSummed_ThenPerDay", () => {
    const a = [{ day: TODAY, codeHostCalls: 1, agentMinutes: 0.1 }];
    const b = [{ day: TODAY, codeHostCalls: 2, agentMinutes: 0.2 }];
    expect(sumUsage([a, b])).toEqual([{ day: TODAY, codeHostCalls: 3, agentMinutes: 0.3 }]);
  });
});

async function setUp(calls: InMemoryCodeHostCallDayStore) {
  const tracker = new InMemoryWorkTracker();
  const runs = new InMemoryRunStore();
  for (const key of ["AI", "MEDI"]) await tracker.createProject({ name: key, key });
  const ended = async (projectId: string, start: string, end: string) => {
    const r = await runs.create({
      projectId,
      ticketId: null,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    });
    await runs.update(r.id, { status: "succeeded", startedAt: start, endedAt: end }, ["queued"]);
  };
  await ended("ai", "2026-12-22T09:00:00.000Z", "2026-12-22T09:45:00.000Z");
  // Before a 1-week window's Monday, but inside the 14 days.
  await ended("ai", "2026-12-15T09:00:00.000Z", "2026-12-15T09:10:00.000Z");
  await ended("medi", "2026-12-22T08:00:00.000Z", "2026-12-22T08:20:00.000Z");
  await calls.add([
    { projectId: "ai", day: TODAY, calls: 900 },
    { projectId: "medi", day: TODAY, calls: 100 },
    { projectId: null, day: TODAY, calls: 50 },
  ]);
  const reader = new DashboardReader(
    tracker,
    new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
    new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
    undefined,
    { calls },
  );
  return reader;
}

const on = (usage: DashboardUsageDay[], day: string) => usage.find((u) => u.day === day);

describe("DashboardReader usage (AI-1060)", () => {
  it("GivenAProject_WhenRead_ThenItsCallsAndMinutesPerDayForThe14DaysWhateverTheWeeks", async () => {
    const reader = await setUp(new InMemoryCodeHostCallDayStore());
    const dash = await reader.project("ai", dashboardWindow(NOW, 1));
    expect(dash.usage).toHaveLength(14);
    expect(on(dash.usage, TODAY)).toEqual({ day: TODAY, codeHostCalls: 900, agentMinutes: 45 });
    expect(on(dash.usage, LAST_WEEK)?.agentMinutes).toBe(10);
    // The weekly figures still count only the window's week.
    expect(dash.weeks.reduce((n, w) => n + w.cost.runs, 0)).toBe(1);
    expect(dash.partial).not.toContain("usage");
  });

  it("GivenEveryProject_WhenRead_ThenEachProjectsUsageTheirSumAndThePlatformRow", async () => {
    const reader = await setUp(new InMemoryCodeHostCallDayStore());
    const readable = (id: string) => Promise.resolve(id === "ai" || id === "medi");
    const dash = await reader.all(dashboardWindow(NOW, 2), readable, "andy");
    expect(on(dash.usage, TODAY)).toEqual({ day: TODAY, codeHostCalls: 1000, agentMinutes: 65 });
    expect(on(dash.platformUsage, TODAY)?.codeHostCalls).toBe(50);
    expect(dash.projects.map((p) => on(p.usage, TODAY)?.codeHostCalls)).toEqual([900, 100]);
  });

  it("GivenAProjectTheCallerCannotRead_WhenEveryProjectIsRead_ThenItIsLeftOut", async () => {
    const reader = await setUp(new InMemoryCodeHostCallDayStore());
    const dash = await reader.all(dashboardWindow(NOW, 2), async (id) => id === "ai", "andy");
    expect(dash.projects.map((p) => p.projectId)).toEqual(["ai"]);
    expect(on(dash.usage, TODAY)?.codeHostCalls).toBe(900);
  });

  it("GivenTheCallStoreFails_WhenRead_ThenUsageSaysPartialAndTheRestStillShows", async () => {
    const calls = new InMemoryCodeHostCallDayStore();
    const reader = await setUp(calls);
    vi.spyOn(calls, "list").mockRejectedValue(new Error("down"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dash = await reader.project("ai", dashboardWindow(NOW, 1));
    log.mockRestore();
    expect(dash.partial).toContain("usage");
    expect(on(dash.usage, TODAY)).toEqual({ day: TODAY, codeHostCalls: 0, agentMinutes: 45 });
  });
});

describe("DashboardRunDays agent minutes (AI-1060)", () => {
  it("GivenARecordFromBeforeAgentMinutes_WhenRead_ThenTheDayIsRebuilt", async () => {
    const runs = new InMemoryRunStore();
    const store = new InMemoryDashboardDayStore();
    const days = new DashboardRunDays(store, runs, () => Promise.resolve([]));
    const [first] = (await days.forDays("ai", new Date(TODAY), new Date(TODAY))).days;
    await store.put({ ...first!, agentMinutes: null, readAt: first!.readAt });
    const put = vi.spyOn(store, "put");
    const again = await days.forDays("ai", new Date(TODAY), new Date(TODAY));
    expect(put).toHaveBeenCalledTimes(1);
    expect(again.days[0]?.agentMinutes).toBe(0);
  });
});
