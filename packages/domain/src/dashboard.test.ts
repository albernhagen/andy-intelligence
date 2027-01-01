import {
  InMemoryDashboardDayStore,
  InMemoryPrOutcomeStore,
  InMemoryStallStore,
  InMemoryStageMoveStore,
  type PrOutcomeStore,
  type StageMoveStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  buildRun,
  type Run,
  type RunMetrics,
  type Ticket,
  type TicketEvent,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DashboardReader,
  MAX_DASHBOARD_PROJECTS,
  dashboardFigures,
  dashboardWindow,
  type DashboardData,
} from "./dashboard";
import { DashboardRunDays, runDayTotals } from "./dashboard-days";
import { MAX_LATEST_MERGES_READ } from "./project-stall-reads";
import { DashboardStageMoves } from "./dashboard-stage-moves";
import { STAGE_MOVES_MAX_AGE_MS } from "./dashboard-stage-moves";

// A Thursday; with two weeks the window is Mon 2 Nov to now, split at Mon 9 Nov.
const NOW = new Date("2026-11-12T12:00:00.000Z");
const WINDOW = dashboardWindow(NOW, 2);
const WEEK1 = "2026-11-03T12:00:00.000Z";
const WEEK2 = "2026-11-10T12:00:00.000Z";
const BEFORE = "2026-10-20T12:00:00.000Z";
const USAGE = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 10,
  cacheWriteTokens: 5,
  turns: 7,
  wallMs: 1000,
};

const ticket = (n: number, over: Partial<Ticket> = {}): Ticket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    stage: "backlog",
    size: "M",
    archived: false,
    createdAt: BEFORE,
    updatedAt: BEFORE,
    ...over,
  }) as Ticket;

const move = (ticketId: string, from: string, to: string, at: string): TicketEvent => ({
  id: `${ticketId}-${at}-${to}`,
  ticketId,
  kind: "stage_changed",
  actor: "system",
  runId: null,
  body: null,
  data: { from, to, forced: false },
  createdAt: at,
});

const metrics = (over: Partial<RunMetrics>): RunMetrics => ({
  ciGreenFirstTry: null,
  reviewFailures: [],
  reviewBlockers: null,
  andyCommits: null,
  reworks: null,
  costEstimateUsd: null,
  ...over,
});

const run = (id: string, over: Partial<Run> = {}): Run => ({
  ...buildRun(
    {
      projectId: "ai",
      ticketId: "t1",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    },
    id,
    new Date(WEEK1),
  ),
  status: "succeeded",
  endedAt: WEEK1,
  costUsd: 1,
  usage: USAGE,
  ...over,
});

/** The window's daily records built from `endedRuns`, as the stored ones are (AI-624). */
const data = ({
  endedRuns = [],
  ...over
}: Partial<DashboardData> & { endedRuns?: Run[] } = {}): DashboardData => {
  const ticketsById = new Map((over.tickets ?? []).map((t) => [t.id, t]));
  const runDays = Array.from({ length: WINDOW.weeks * 7 }, (_, i) =>
    runDayTotals({
      projectId: "ai",
      day: new Date(WINDOW.from.getTime() + i * 24 * 3_600_000).toISOString(),
      runs: endedRuns,
      ticketsById,
      readAt: NOW.toISOString(),
      complete: true,
    }),
  );
  return { tickets: [], ticketEvents: new Map(), runDays, partial: [], ...over };
};

/** A reader over the tracker and runs, its stored records in memory (AI-624, AI-625). */
const newReader = (
  tracker: InMemoryWorkTracker,
  runs: InMemoryRunStore,
  now: () => number = Date.now,
  moves: StageMoveStore = new InMemoryStageMoveStore(),
) =>
  new DashboardReader(
    tracker,
    new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
    new DashboardStageMoves(tracker, moves, now),
  );

describe("dashboardWindow (AI-102)", () => {
  it("GivenAThursday_WhenTwoWeeksAreAsked_ThenTheWindowStartsOnTheEarlierMondayAndEndsNow", () => {
    expect(WINDOW.from.toISOString()).toBe("2026-11-02T00:00:00.000Z");
    expect(WINDOW.to).toBe(NOW);
    expect(WINDOW.weeks).toBe(2);
  });

  it("GivenNoWeeks_WhenTheWindowIsBuilt_ThenItCoversEightWeeks", () => {
    expect(dashboardWindow(NOW).weeks).toBe(8);
  });

  it("GivenTooManyWeeks_WhenTheWindowIsBuilt_ThenItIsClampedToTwentySix", () => {
    expect(dashboardWindow(NOW, 500).weeks).toBe(26);
    expect(dashboardWindow(NOW, 0).weeks).toBe(1);
  });
});

describe("dashboardFigures (AI-102)", () => {
  it("GivenStageMoves_WhenFiguresAreBuilt_ThenEachWeekCountsTicketsByTheirStageAtItsEnd", () => {
    const moved = ticket(1, { stage: "done", updatedAt: WEEK2 });
    const still = ticket(2, { stage: "in_progress" });
    const later = ticket(3, { createdAt: WEEK2, updatedAt: WEEK2 });
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [moved, still, later],
        ticketEvents: new Map([
          ["t1", [move("t1", "backlog", "ready", WEEK1), move("t1", "ready", "done", WEEK2)]],
          ["t3", []],
        ]),
      }),
    );

    const [first, second] = figures.weeks;
    expect(first).toMatchObject({
      start: "2026-11-02T00:00:00.000Z",
      end: "2026-11-09T00:00:00.000Z",
      ticketsByStage: { ready: 1, in_progress: 1, done: 0, backlog: 0 },
    });
    expect(second).toMatchObject({
      end: NOW.toISOString(),
      ticketsByStage: { ready: 0, in_progress: 1, done: 1, backlog: 1 },
    });
  });

  it("GivenTicketsDoneInAWeek_WhenFiguresAreBuilt_ThenLeadTimeHasMedianAndP90", () => {
    const hoursBefore = (h: number) => new Date(Date.parse(WEEK2) - h * 3_600_000).toISOString();
    const ids = [1, 2, 3, 4];
    const leads = [10, 20, 30, 100];
    const events = new Map(
      ids.map((n, i) => [
        `t${n}`,
        [
          move(`t${n}`, "backlog", "ready", hoursBefore(leads[i]!)),
          move(`t${n}`, "ready", "in_progress", hoursBefore(1)),
          move(`t${n}`, "in_progress", "done", WEEK2),
        ],
      ]),
    );
    const figures = dashboardFigures(
      WINDOW,
      data({ tickets: ids.map((n) => ticket(n, { updatedAt: WEEK2 })), ticketEvents: events }),
    );

    expect(figures.weeks[1]!.leadTimeHours).toEqual({ median: 20, p90: 100, count: 4 });
    expect(figures.weeks[0]!.leadTimeHours).toEqual({ median: null, p90: null, count: 0 });
  });

  it("GivenATicketThatSkippedReady_WhenItIsDone_ThenLeadTimeStartsAtInProgress", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1, { updatedAt: WEEK2 })],
        ticketEvents: new Map([
          [
            "t1",
            [
              move("t1", "backlog", "in_progress", "2026-11-10T10:00:00.000Z"),
              move("t1", "in_progress", "done", WEEK2),
            ],
          ],
        ]),
      }),
    );

    expect(figures.weeks[1]!.leadTimeHours).toEqual({ median: 2, p90: 2, count: 1 });
  });

  it("GivenAReopenedTicket_WhenItIsDoneAgain_ThenEachCompletionIsMeasuredFromItsOwnStart", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1, { stage: "done", updatedAt: WEEK2 })],
        ticketEvents: new Map([
          [
            "t1",
            [
              move("t1", "backlog", "ready", "2026-11-03T08:00:00.000Z"),
              move("t1", "ready", "done", "2026-11-03T12:00:00.000Z"),
              move("t1", "done", "backlog", "2026-11-04T00:00:00.000Z"),
              move("t1", "backlog", "ready", "2026-11-10T09:00:00.000Z"),
              move("t1", "ready", "in_progress", "2026-11-10T10:00:00.000Z"),
              move("t1", "in_progress", "done", WEEK2),
            ],
          ],
        ]),
      }),
    );

    expect(figures.weeks.map((w) => w.leadTimeHours)).toEqual([
      { median: 4, p90: 4, count: 1 },
      { median: 3, p90: 3, count: 1 },
    ]);
  });

  it("GivenAMoveBackFromReview_WhenFiguresAreBuilt_ThenItCountsAsReworkInItsWeek", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1, { stage: "in_progress", updatedAt: WEEK2 })],
        ticketEvents: new Map([
          [
            "t1",
            [
              move("t1", "in_progress", "ready_for_review", WEEK1),
              move("t1", "ready_for_review", "in_progress", WEEK2),
            ],
          ],
        ]),
      }),
    );

    expect(figures.weeks.map((w) => w.reworks)).toEqual([0, 1]);
  });

  it("GivenBuildRunsWithMetrics_WhenFiguresAreBuilt_ThenCiGreenRateAndReviewBlockersAreCounted", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        endedRuns: [
          run("r1", { metrics: metrics({ ciGreenFirstTry: true, reviewBlockers: 0 }) }),
          run("r2", { metrics: metrics({ ciGreenFirstTry: false, reviewBlockers: 2 }) }),
          run("r3", { metrics: metrics({ ciGreenFirstTry: true, reviewBlockers: 1 }) }),
          run("r4", { metrics: metrics({}) }),
        ],
      }),
    );

    expect(figures.weeks[0]).toMatchObject({
      ciGreenFirstTry: { green: 2, known: 3, rate: 0.667 },
      reviewBlockers: 3,
    });
    expect(figures.weeks[1]!.ciGreenFirstTry).toEqual({ green: 0, known: 0, rate: null });
  });

  it("GivenRunsOfSeveralStepsAndSizes_WhenFiguresAreBuilt_ThenCostIsGroupedByStepAndSize", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1, { size: "M" }), ticket(2, { size: null })],
        endedRuns: [
          run("r1", { step: "build", costUsd: 2, quotaDelta: { "5h": 1.5, weekly: null } }),
          run("r2", { step: "refine", ticketId: "t2", costUsd: 0.5 }),
          run("r3", { step: "review", ticketId: null, costUsd: 0.25 }),
        ],
      }),
    );

    const week = figures.weeks[0]!;
    expect(week.cost).toEqual({
      runs: 3,
      unknownCostRuns: 0,
      noUsageRuns: 0,
      priceUnknownRuns: 0,
      estimatedCostUsd: 2.75,
      tokensIn: 345,
      tokensOut: 150,
      turns: 21,
      cappedTurns: 0,
      quotaDelta: { "5h": 1.5, weekly: null },
    });
    const step = (s: string) => week.byStep.find((b) => b.step === s)!;
    expect(step("build")).toMatchObject({ runs: 1, estimatedCostUsd: 2, tokensIn: 115 });
    expect(step("refine")).toMatchObject({ runs: 1, estimatedCostUsd: 0.5 });
    expect(step("plan")).toMatchObject({ runs: 0, estimatedCostUsd: 0 });
    const size = (s: string) => week.bySize.find((b) => b.size === s)!;
    expect(size("M")).toMatchObject({ runs: 1, estimatedCostUsd: 2 });
    expect(size("unsized")).toMatchObject({ runs: 2, estimatedCostUsd: 0.75 });
    expect(week.bySize.map((b) => b.size)).toEqual(["S", "M", "L", "unsized"]);
  });

  it("GivenARunWithNoUsage_WhenFiguresAreBuilt_ThenItCountsAsUnknownCostNotZero", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        endedRuns: [
          run("r1", { costUsd: 1 }),
          run("r2", { usage: null, costUsd: 3 }),
          run("r3", { usage: null, costUsd: null }),
          run("r4", { costUsd: null }),
        ],
      }),
    );

    expect(figures.weeks[0]!.cost).toMatchObject({
      runs: 4,
      unknownCostRuns: 3,
      noUsageRuns: 2,
      priceUnknownRuns: 1,
      estimatedCostUsd: 1,
      tokensIn: 230,
    });
    expect(figures.expensiveRuns.map((r) => r.id)).toEqual(["r1"]);
  });

  it("GivenAVerifyRun_WhenItIsAmongTheCostliest_ThenItListsTheTicketsItVerified", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1), ticket(2)],
        endedRuns: [
          run("v1", { step: "verify", ticketId: null, verifyTicketIds: ["t2", "gone", "t1"] }),
        ],
      }),
    );

    expect(figures.expensiveRuns[0]).toMatchObject({
      ticketKey: null,
      verifyTicketKeys: ["AI-2", "AI-1"],
    });
  });

  it("GivenActiveOrOutOfWindowRuns_WhenFiguresAreBuilt_ThenTheyAreNotCounted", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        endedRuns: [run("r1", { status: "running" }), run("r2", { endedAt: BEFORE })],
      }),
    );

    expect(figures.weeks.map((w) => w.cost.runs)).toEqual([0, 0]);
  });

  it("GivenSixPricedRuns_WhenFiguresAreBuilt_ThenTheFiveCostliestAreListedWithTheirTicketKey", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1)],
        endedRuns: [1, 6, 3, 2, 5, 4].map((usd) =>
          run(`r${usd}`, { costUsd: usd, endedAt: usd > 3 ? WEEK2 : WEEK1 }),
        ),
      }),
    );

    expect(figures.expensiveRuns.map((r) => r.id)).toEqual(["r6", "r5", "r4", "r3", "r2"]);
    expect(figures.expensiveRuns[0]).toMatchObject({
      projectId: "ai",
      ticketKey: "AI-1",
      step: "build",
      costUsd: 6,
      costIsEstimate: false,
      endedAt: WEEK2,
    });
  });
});

describe("dashboardFigures bugs against merged tickets (AI-1198)", () => {
  const bug = (n: number, source: string | null, createdAt = WEEK2) =>
    ticket(n, { type: "bug", sourceTicketId: source, createdAt, updatedAt: createdAt });

  it("GivenBugsMadeThisWeek_WhenComputed_ThenOnlyThoseWhoseSourceWasDoneThenCount", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [
          // Done before the window: no history read, its current stage held.
          ticket(1, { stage: "done" }),
          // Done during week 2, before bug 12 was made and after bug 11.
          ticket(2, { stage: "done", updatedAt: WEEK2 }),
          ticket(3, { stage: "in_progress" }),
          bug(10, "t1"),
          bug(11, "t2", "2026-11-09T06:00:00.000Z"),
          bug(12, "t2", "2026-11-11T06:00:00.000Z"),
          bug(13, "t3"),
          bug(14, null),
          // Made in week 1: counted there, not in week 2.
          bug(15, "t1", WEEK1),
          // Not a bug: a chore with a source doesn't count.
          ticket(16, { type: "chore", sourceTicketId: "t1", createdAt: WEEK2 }),
        ],
        ticketEvents: new Map([["t2", [move("t2", "verifying", "done", WEEK2)]]]),
      }),
    );

    expect(figures.weeks[0]!.outcomes!.bugsFromMerged).toEqual({ value: 1, gap: null });
    expect(figures.weeks[1]!.outcomes!.bugsFromMerged).toEqual({ value: 2, gap: null });
  });

  it("GivenNoBugWithASource_WhenComputed_ThenTheRowIsZero", () => {
    const figures = dashboardFigures(WINDOW, data({ tickets: [bug(10, null)] }));

    expect(figures.weeks[1]!.outcomes!.bugsFromMerged).toEqual({ value: 0, gap: null });
  });

  it("GivenCappedStageMoves_WhenComputed_ThenTheRowIsNotRead", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({ tickets: [ticket(1, { stage: "done" }), bug(10, "t1")], partial: ["leadTime"] }),
    );

    expect(figures.weeks[1]!.outcomes!.bugsFromMerged).toEqual({ value: null, gap: "not_read" });
  });
});

describe("dashboardFigures Needs-you flags per Done ticket (AI-1184, AI-1542)", () => {
  const edit = (id: string, diff: Record<string, unknown>, at: string): TicketEvent => ({
    ...move(id, "ready", "done", at),
    kind: "fields_changed",
    data: { diff },
  });
  const flag = (id: string, at: string, to = true) =>
    edit(id, { needsAttention: { from: !to, to } }, at);

  it("GivenFlagsAndDoneMoves_WhenComputed_ThenEachWeeksFlagsAreDividedByItsDoneTickets", () => {
    const figures = dashboardFigures(
      WINDOW,
      data({
        tickets: [ticket(1), ticket(2), ticket(3, { type: "epic" })],
        ticketEvents: new Map([
          // Week 1: one flag, nothing done. Clearing it, or another field's change, isn't a flag.
          [
            "t1",
            [
              flag("t1", WEEK1),
              flag("t1", WEEK2, false),
              edit("t1", { title: { from: "a", to: "b" } }, WEEK2),
              flag("t1", WEEK2),
              move("t1", "verifying", "done", WEEK2),
            ],
          ],
          ["t2", [move("t2", "verifying", "done", WEEK2)]],
          // An epic's flag asks Andy too; its move to Done follows its tickets'.
          ["t3", [flag("t3", WEEK2), flag("t3", WEEK2), move("t3", "in_progress", "done", WEEK2)]],
        ]),
      }),
    );

    expect(figures.weeks.map((w) => w.outcomes!.needsYouPerDone)).toEqual([
      { value: null, gap: "nothing_merged" },
      { value: 1.5, gap: null },
    ]);
  });
});

class CappedRunStore extends InMemoryRunStore {
  override async listEndedBetween(projectId: string, from: string, to: string, limit: number) {
    return { ...(await super.listEndedBetween(projectId, from, to, limit)), complete: false };
  }
}

async function seed(tracker: InMemoryWorkTracker, runs: InMemoryRunStore, key: string) {
  const project = await tracker.createProject({ name: key, key });
  const t = await tracker.createTicket(project.id, { type: "feature", title: "x" }, "andy");
  await tracker.updateTicket(
    project.id,
    t.id,
    { stage: { to: "ready", forced: false, reason: null } },
    "andy",
  );
  const r = await runs.create({
    projectId: project.id,
    ticketId: t.id,
    step: "build",
    route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
    tier: null,
  });
  await runs.update(
    r.id,
    { status: "succeeded", endedAt: new Date().toISOString(), costUsd: 2, usage: USAGE },
    ["queued"],
  );
  return project;
}

/** Every project readable: today's one owner. */
const readAll = () => Promise.resolve(true);

describe("DashboardReader (AI-102)", () => {
  const window = () => dashboardWindow(new Date(Date.now() + 1000), 2);

  it("GivenAProject_WhenItsDashboardIsRead_ThenStoredTicketsAndRunsAreCounted", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");

    const dash = await newReader(tracker, runs).project("ai", window());

    expect(dash).toMatchObject({ projectId: "ai", key: "AI", partial: [] });
    const now = dash.weeks.at(-1)!;
    expect(now.ticketsByStage.ready).toBe(1);
    expect(now.cost).toMatchObject({ runs: 1, estimatedCostUsd: 2 });
  });

  it("GivenAnUnchangedTicket_WhenTheDashboardIsReadAgain_ThenOnlyChangedTicketsHistoriesAreRead", async () => {
    let at = Date.now() - 60_000;
    const tracker = new InMemoryWorkTracker(() => new Date((at += 10)));
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    const [ticket] = await tracker.listTickets("ai");
    const reader = newReader(tracker, runs);
    await reader.project("ai", window());
    const histories = vi.spyOn(tracker, "listStageChanges");

    await reader.project("ai", window());
    expect(histories).not.toHaveBeenCalled();

    await tracker.updateTicket(
      "ai",
      ticket!.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    const w = window();
    const dash = await reader.project("ai", w);
    expect(histories).toHaveBeenCalledTimes(1);
    expect(dash).toEqual(await newReader(tracker, runs).project("ai", w));
  });

  it("GivenACachedHistoryAnHourOld_WhenTheDashboardIsRead_ThenItIsReadAgainThoughTheTicketIsUnchanged", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    let now = 0;
    const reader = newReader(tracker, runs, () => now);
    const w = window();
    await reader.project("ai", w);
    const histories = vi.spyOn(tracker, "listStageChanges");

    now = STAGE_MOVES_MAX_AGE_MS - 1;
    await reader.project("ai", w);
    expect(histories).not.toHaveBeenCalled();

    now = STAGE_MOVES_MAX_AGE_MS;
    await reader.project("ai", w);
    expect(histories).toHaveBeenCalled();
  });

  it("GivenATicketUnchangedSinceTheWindow_WhenTheDashboardIsRead_ThenItCountsWithNoHistoryRead", async () => {
    const tracker = new InMemoryWorkTracker(() => new Date(Date.now() - 60 * 86_400_000));
    await tracker.createProject({ name: "AI", key: "AI" });
    await tracker.createTicket("ai", { title: "Old" }, "andy");
    const histories = vi.spyOn(tracker, "listStageChanges");

    const dash = await newReader(tracker, new InMemoryRunStore()).project("ai", window());

    expect(histories).not.toHaveBeenCalled();
    expect(dash.weeks.at(-1)!.ticketsByStage.backlog).toBe(1);
    expect(dash).not.toHaveProperty("factory");
  });

  it("GivenAnUnknownProject_WhenItsDashboardIsRead_ThenNotFound", async () => {
    const reader = newReader(new InMemoryWorkTracker(), new InMemoryRunStore());

    await expect(reader.project("nope", window())).rejects.toMatchObject({ code: "not_found" });
  });

  it("GivenTheRunCapIsReached_WhenTheDashboardIsRead_ThenRunFiguresAreMarkedPartial", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new CappedRunStore();
    await seed(tracker, runs, "AI");

    const dash = await newReader(tracker, runs).project("ai", window());

    expect(dash.partial).toEqual([
      "ciGreenFirstTry",
      "reviewBlockers",
      "cost",
      "expensiveRuns",
      "usage",
    ]);
  });

  it("GivenAThousandChangedTickets_WhenTheDashboardIsRead_ThenNoTicketFigureIsPartial", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    for (let i = 0; i < 1_000; i++) {
      await tracker.createTicket(project.id, { title: `t${i}` }, "andy");
    }

    const dash = await newReader(tracker, new InMemoryRunStore()).project("ai", window());

    expect(dash.partial).toEqual([]);
    expect(dash.weeks.at(-1)!.ticketsByStage.backlog).toBe(1_000);
  });

  it("GivenTicketMovesStoredByAnotherInstance_WhenTheDashboardIsRead_ThenNoHistoryIsRead", async () => {
    const tracker = new InMemoryWorkTracker(() => new Date(Date.now() - 60_000));
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    const store = new InMemoryStageMoveStore();
    const w = window();
    const first = await newReader(tracker, runs, Date.now, store).project("ai", w);
    const histories = vi.spyOn(tracker, "listStageChanges");

    const second = await newReader(tracker, runs, Date.now, store).project("ai", w);

    expect(histories).not.toHaveBeenCalled();
    expect(second).toEqual(first);
  });

  it("GivenTwoProjects_WhenAllIsRead_ThenFiguresAreSummedAndListedPerProject", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "BB");
    await seed(tracker, runs, "AI");

    const dash = await newReader(tracker, runs).all(window(), readAll, "user:a");

    expect(dash.projects.map((p) => p.key)).toEqual(["AI", "BB"]);
    expect(dash.projects[0]!.weeks.at(-1)!.cost.estimatedCostUsd).toBe(2);
    const now = dash.weeks.at(-1)!;
    expect(now.cost).toMatchObject({ runs: 2, estimatedCostUsd: 4 });
    expect(now.ticketsByStage.ready).toBe(2);
    expect(dash.expensiveRuns).toHaveLength(2);
    expect(dash.partial).toEqual([]);
  });

  it("GivenAProjectTheCallerMayNotRead_WhenAllIsRead_ThenItIsLeftOutOfTheListAndTheSums", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "BB");
    await seed(tracker, runs, "AI");

    const dash = await newReader(tracker, runs).all(
      window(),
      (id) => Promise.resolve(id !== "bb"),
      "user:a",
    );

    expect(dash.projects.map((p) => p.key)).toEqual(["AI"]);
    expect(dash.weeks.at(-1)!.cost).toMatchObject({ runs: 1, estimatedCostUsd: 2 });
  });

  it("GivenMoreProjectsThanTheCap_WhenAllIsRead_ThenProjectsAreMarkedPartial", async () => {
    const tracker = new InMemoryWorkTracker();
    for (let i = 0; i <= MAX_DASHBOARD_PROJECTS; i++) {
      await tracker.createProject({ name: `P${i}`, key: `P${String(i).padStart(2, "0")}` });
    }

    const dash = await newReader(tracker, new InMemoryRunStore()).all(window(), readAll, "user:a");

    expect(dash.projects).toHaveLength(MAX_DASHBOARD_PROJECTS);
    expect(dash.partial).toEqual(["projects"]);
  });

  it("GivenOneProjectHitsTheRunCap_WhenAllIsRead_ThenTheTotalIsMarkedPartialToo", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new CappedRunStore();
    await seed(tracker, runs, "AI");

    const dash = await newReader(tracker, runs).all(window(), readAll, "user:a");

    expect(dash.partial).toContain("cost");
    expect(dash.projects[0]!.partial).toContain("cost");
  });
});

describe("DashboardReader project activity (AI-1064)", () => {
  const window = () => dashboardWindow(new Date(Date.now() + 1000), 2);
  const DAYS_AGO = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();

  /** A reader that lists activity from these runs and merged PRs. */
  const activityReader = (
    tracker: InMemoryWorkTracker,
    runs: InMemoryRunStore,
    prs: Pick<PrOutcomeStore, "listLatestMerged">,
  ) =>
    new DashboardReader(
      tracker,
      new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
      new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
      undefined,
      { activity: { runs, prs } },
    );

  it("GivenProjectsTheCallerMayAndMayNotRead_WhenAllIsRead_ThenOnlyReadableOnesAreListed", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "BB");
    await seed(tracker, runs, "AI");
    const prs = new InMemoryPrOutcomeStore();
    await prs.markMerged("ai", "o/ai", 1, DAYS_AGO, "AI-1");
    await prs.markMerged("bb", "o/bb", 2, DAYS_AGO, "BB-2");

    const dash = await activityReader(tracker, runs, prs).all(
      window(),
      (id) => Promise.resolve(id !== "bb"),
      "user:a",
    );

    expect(dash.idle).toEqual([
      {
        projectId: "ai",
        key: "AI",
        lastMergeAt: DAYS_AGO,
        mergesReadBack: null,
        readyTickets: 1,
        openStalls: null,
        stalls: [],
        reason: "auto_build_off",
        stalled: false,
      },
    ]);
  });

  it("GivenRecordedStalls_WhenAllIsRead_ThenEachProjectShowsItsOpenStallCount", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    const stalls = new InMemoryStallStore();
    const stall = {
      ticketKey: "AI-1",
      stage: "in_progress" as const,
      prNumber: null,
      idleSince: DAYS_AGO,
      blocked: [],
    };
    await stalls.record(
      "ai",
      [
        { ...stall, ticketId: "t1" },
        { ...stall, ticketId: "t2" },
      ],
      [],
      DAYS_AGO,
    );
    const reader = new DashboardReader(
      tracker,
      new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
      new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
      undefined,
      { activity: { runs, prs: new InMemoryPrOutcomeStore(), stalls } },
    );

    const dash = await reader.all(window(), readAll, "user:a");

    expect(dash.idle[0]?.openStalls).toBe(2);
  });

  it("GivenReadyTicketsAndNoStartOrMergeFor24Hours_WhenAllIsRead_ThenTheProjectIsStalled", async () => {
    const tracker = new InMemoryWorkTracker();
    await seed(tracker, new InMemoryRunStore(), "AI");
    await tracker.updateProject("ai", { autoBuild: true });
    const prs = new InMemoryPrOutcomeStore();
    await prs.markMerged("ai", "o/ai", 1, DAYS_AGO, "AI-1");

    const dash = await activityReader(tracker, new InMemoryRunStore(), prs).all(
      window(),
      readAll,
      "user:a",
    );

    expect(dash.idle[0]).toMatchObject({ reason: null, stalled: true, lastMergeAt: DAYS_AGO });
  });

  it("GivenATaskStartedToday_WhenAllIsRead_ThenTheProjectIsNotStalled", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    await tracker.updateProject("ai", { autoBuild: true });

    const dash = await activityReader(tracker, runs, new InMemoryPrOutcomeStore()).all(
      window(),
      readAll,
      "user:a",
    );

    expect(dash.idle[0]).toMatchObject({ stalled: false, lastMergeAt: null });
  });

  it("GivenACappedRunReadWithNoStartFound_WhenAllIsRead_ThenTheProjectIsNotStalled", async () => {
    const tracker = new InMemoryWorkTracker();
    await seed(tracker, new InMemoryRunStore(), "AI");
    await tracker.updateProject("ai", { autoBuild: true });

    const dash = await activityReader(
      tracker,
      new CappedRunStore(),
      new InMemoryPrOutcomeStore(),
    ).all(window(), readAll, "user:a");

    expect(dash.idle[0]).toMatchObject({ stalled: false });
  });

  it("GivenNoMergeEver_WhenAllIsRead_ThenNoMergeTimeAndNoReadBack", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");

    const dash = await activityReader(tracker, runs, new InMemoryPrOutcomeStore()).all(
      window(),
      readAll,
      "user:a",
    );

    expect(dash.idle[0]).toMatchObject({ lastMergeAt: null, mergesReadBack: null });
  });

  it("GivenTheMergeReadCapIsReachedWithoutAMerge_WhenAllIsRead_ThenItSaysHowFarBackItLooked", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");
    const other = (n: number) => ({
      projectId: "bb",
      repo: "o/bb",
      number: n,
      ciFailed: false,
      reviewFailures: [],
      mergedAt: `2026-12-0${n}T00:00:00.000Z`,
      ticketKey: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    const prs = {
      listLatestMerged: (limit: number) => {
        expect(limit).toBe(MAX_LATEST_MERGES_READ);
        return Promise.resolve({ outcomes: [other(3), other(2)], complete: false });
      },
    };

    const dash = await activityReader(tracker, runs, prs).all(window(), readAll, "user:a");

    expect(dash.idle[0]).toMatchObject({
      lastMergeAt: null,
      mergesReadBack: "2026-12-02T00:00:00.000Z",
    });
  });

  it("GivenNoActivityReads_WhenAllIsRead_ThenNoProjectIsListed", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await seed(tracker, runs, "AI");

    expect((await newReader(tracker, runs).all(window(), readAll, "user:a")).idle).toEqual([]);
  });
});
