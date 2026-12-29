import {
  InMemoryDashboardDayStore,
  InMemoryRunStore,
  InMemoryStageMoveStore,
  InMemoryWorkTracker,
  SCORER_FAILED_GRADES_MAX,
  SCORER_PASS_RATE_RUNS_MAX,
  buildRun,
  type Run,
  type ScorerGrade,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { DashboardReader, dashboardWindow } from "./dashboard";
import { DashboardRunDays } from "./dashboard-days";
import { gradedReadFrom, gradedRuns, scorerPassRates } from "./dashboard-scorers";
import { DashboardStageMoves } from "./dashboard-stage-moves";

// A Thursday; with two weeks the window is Mon 2 Nov to now, split at Mon 9 Nov.
const NOW = new Date("2026-11-12T12:00:00.000Z");
const WINDOW = dashboardWindow(NOW, 2);
const WEEK1 = "2026-11-03T12:00:00.000Z";
const WEEK2 = "2026-11-10T12:00:00.000Z";
const BEFORE = "2026-10-20T12:00:00.000Z";

const grade = (scorer: ScorerGrade["scorer"], passed: boolean): ScorerGrade => ({
  scorer,
  label: passed ? "good" : "weak",
  score: passed ? 0.8 : 0.4,
  passMark: 0.7,
  passed,
  reasoning: "",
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
  ...over,
});

describe("AI-1258: scorer pass rates", () => {
  it("GivenGradesInOneOfTwoWeeks_WhenComputed_ThenEachScorerAndStepHasARatePerWeekAndNullWithoutGrades", () => {
    const runs = gradedRuns([
      run("r1", { scorerGrades: [grade("efficiency", true), grade("code_quality", false)] }),
      run("r2", { scorerGrades: [grade("efficiency", false)] }),
      run("r3", { endedAt: WEEK2, step: "refine", scorerGrades: [grade("efficiency", true)] }),
      run("r4", { scorerGrades: [] }),
      run("r5", { endedAt: BEFORE, scorerGrades: [grade("efficiency", false)] }),
    ]);

    const rates = scorerPassRates(WINDOW, runs, [{ id: "t1", key: "AI-1" }]);

    expect(rates.rates).toEqual([
      {
        scorer: "code_quality",
        step: "build",
        weeks: [
          { graded: 1, passed: 0, rate: 0, read: true },
          { graded: 0, passed: 0, rate: null, read: true },
        ],
      },
      {
        scorer: "efficiency",
        step: "refine",
        weeks: [
          { graded: 0, passed: 0, rate: null, read: true },
          { graded: 1, passed: 1, rate: 1, read: true },
        ],
      },
      {
        scorer: "efficiency",
        step: "build",
        weeks: [
          { graded: 2, passed: 1, rate: 0.5, read: true },
          { graded: 0, passed: 0, rate: null, read: true },
        ],
      },
    ]);
    expect(rates.failedTotal).toBe(2);
    expect(rates.failed.map((f) => [f.runId, f.scorer, f.ticketKey])).toEqual([
      ["r1", "code_quality", "AI-1"],
      ["r2", "efficiency", "AI-1"],
    ]);
  });

  it("GivenACutRead_WhenComputed_ThenWeeksTheReadDidNotFullyReachAreMarkedNotRead", () => {
    const runs = gradedRuns([
      run("r1", { endedAt: WEEK2, scorerGrades: [grade("efficiency", true)] }),
    ]);

    const rates = scorerPassRates(WINDOW, runs, [], gradedReadFrom(runs, false, NOW.toISOString()));

    expect(rates.rates[0]!.weeks).toEqual([
      { graded: 0, passed: 0, rate: null, read: false },
      { graded: 1, passed: 1, rate: 1, read: false },
    ]);
    expect(gradedReadFrom(runs, true, NOW.toISOString())).toBeNull();
    expect(gradedReadFrom([], false, NOW.toISOString())).toBe(NOW.toISOString());
    // Read back to the start of week 2: week 2 is whole, week 1 is not.
    const back = scorerPassRates(WINDOW, runs, [], "2026-11-08T23:00:00.000Z");
    expect(back.rates[0]!.weeks.map((w) => w.read)).toEqual([false, true]);
  });

  it("GivenMoreFailedGradesThanTheList_WhenComputed_ThenTheNewestAreListedAndAllCounted", () => {
    const runs = gradedRuns(
      Array.from({ length: SCORER_FAILED_GRADES_MAX + 3 }, (_, i) =>
        run(`r${String(i).padStart(2, "0")}`, {
          endedAt: new Date(Date.parse(WEEK1) + i * 60_000).toISOString(),
          scorerGrades: [grade("efficiency", false)],
        }),
      ),
    );

    const rates = scorerPassRates(WINDOW, runs, []);

    expect(rates.failedTotal).toBe(SCORER_FAILED_GRADES_MAX + 3);
    expect(rates.failed).toHaveLength(SCORER_FAILED_GRADES_MAX);
    expect(rates.failed[0]!.runId).toBe(`r${SCORER_FAILED_GRADES_MAX + 2}`);
    expect(rates.failed[0]!.ticketKey).toBeNull();
  });
});

describe("AI-1258: scorer pass rates on the dashboard read", () => {
  const reader = (tracker: InMemoryWorkTracker, runs: InMemoryRunStore) =>
    new DashboardReader(
      tracker,
      new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
      new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
      undefined,
      { runs },
    );

  async function seed() {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    for (const key of ["AI", "BB"]) {
      const projectId = key.toLowerCase();
      await tracker.createProject({ name: key, key });
      const t = await tracker.createTicket(projectId, { title: "Ships" }, "andy");
      const r = await runs.create({
        projectId,
        ticketId: t.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      await runs.update(
        r.id,
        {
          status: "succeeded",
          endedAt: new Date().toISOString(),
          scorerGrades: [grade("efficiency", key === "AI"), grade("code_quality", false)],
        },
        ["queued"],
      );
    }
    return { tracker, runs };
  }

  it("GivenAProjectTheCallerCannotRead_WhenAllProjectsAreRead_ThenItsGradesAreLeftOutOfRatesAndLinks", async () => {
    const { tracker, runs } = await seed();
    const w = dashboardWindow(new Date(), 2);

    const all = await reader(tracker, runs).all(w, async (id) => id === "ai", "user:andy");

    const counts = (r: { weeks: { graded: number }[] }) =>
      r.weeks.reduce((n, wk) => n + wk.graded, 0);
    expect(all.projects.map((p) => p.key)).toEqual(["AI"]);
    expect(all.scorers!.rates.map((r) => [r.scorer, counts(r)])).toEqual([
      ["code_quality", 1],
      ["efficiency", 1],
    ]);
    expect(all.scorers!.failed.map((f) => f.projectId)).toEqual(["ai"]);
    expect(all.scorers!.failedTotal).toBe(1);
    expect(all.scorers!.rates[1]!.weeks.at(-1)!.rate).toBe(1);
  });

  it("GivenAProject_WhenItsDashboardAndAllProjectsAreRead_ThenItsOwnPassRatesMatch", async () => {
    const { tracker, runs } = await seed();
    const w = dashboardWindow(new Date(), 2);
    const r = reader(tracker, runs);

    const own = await r.project("bb", w);
    const all = await r.all(w, async (id) => id === "bb", "user:andy");

    expect(own.scorers).toEqual(all.scorers);
    expect(own.scorers!.failedTotal).toBe(2);
    expect(own.partial).not.toContain("scorers");
  });

  it("GivenTheRunReadReachesItsCap_WhenTheDashboardIsRead_ThenThePassRatesArePartial", async () => {
    const { tracker, runs } = await seed();
    const read = vi
      .spyOn(runs, "listEndedBetween")
      .mockResolvedValue({ runs: [], complete: false });

    const dash = await reader(tracker, runs).project("ai", dashboardWindow(new Date(), 2));

    expect(read).toHaveBeenCalledWith(
      "ai",
      expect.any(String),
      expect.any(String),
      SCORER_PASS_RATE_RUNS_MAX,
    );
    expect(dash.partial).toContain("scorers");
    expect(dash.scorers).toEqual({ rates: [], failed: [], failedTotal: 0 });
  });

  it("GivenAnotherProjectFillsTheCap_WhenAProjectIsRead_ThenItsUnreachedWeeksAreNotReadNotBlank", async () => {
    const { tracker, runs } = await seed();
    const w = dashboardWindow(new Date(), 2);
    // The store's cap counts every project's tasks: AI's one task came back, and the read was
    // cut there, so only from AI's task onward is known to be whole.
    const all = runs.listEndedBetween.bind(runs);
    vi.spyOn(runs, "listEndedBetween").mockImplementation(async (...args) => ({
      ...(await all(...args)),
      complete: false,
    }));

    const dash = await reader(tracker, runs).project("ai", w);
    const merged = await reader(tracker, runs).all(w, async () => true, "user:andy");

    expect(dash.partial).toContain("scorers");
    expect(dash.scorers!.rates[0]!.weeks.map((wk) => wk.read)).toEqual([false, false]);
    expect(merged.scorers!.rates[0]!.weeks.map((wk) => wk.read)).toEqual([false, false]);
  });

  it("GivenTheRunReadFails_WhenTheDashboardIsRead_ThenThePassRatesArePartialAndTheRestShows", async () => {
    const { tracker, runs } = await seed();
    vi.spyOn(runs, "listEndedBetween").mockRejectedValue(new Error("down"));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const dash = await reader(tracker, runs).project("ai", dashboardWindow(new Date(), 2));

    expect(dash.partial).toContain("scorers");
    expect(dash.weeks).toHaveLength(2);
  });

  it("GivenNoRunStore_WhenTheDashboardIsRead_ThenThereAreNoPassRates", async () => {
    const { tracker, runs } = await seed();
    const plain = new DashboardReader(
      tracker,
      new DashboardRunDays(new InMemoryDashboardDayStore(), runs, (p) => tracker.listTickets(p)),
      new DashboardStageMoves(tracker, new InMemoryStageMoveStore()),
    );

    expect((await plain.project("ai", dashboardWindow(new Date(), 2))).scorers).toBeNull();
  });
});
