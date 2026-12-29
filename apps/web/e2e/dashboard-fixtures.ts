import { expect, type Page, type Route } from "@playwright/test";
import type { DashboardCost, DashboardWeek, ProjectDashboard, RunStep } from "@andy/contracts";

/**
 * AI-117: M4.10: Dashboards screen. The dashboard read uses the server's real clock, so its
 * weeks would move; screenshots serve this fixed eight-week dashboard instead (`mockDashboards`).
 * Everything else (shell, header count) comes from the seeded fake API.
 */

const STEPS: RunStep[] = ["refine", "plan", "build", "review", "verify", "sync", "epic-chat"];

const cost = (runs: number, usd: number, quota: number | null): DashboardCost => ({
  runs,
  unknownCostRuns: runs > 3 ? 1 : 0,
  noUsageRuns: runs > 3 ? 1 : 0,
  priceUnknownRuns: 0,
  estimatedCostUsd: usd,
  tokensIn: Math.round(usd * 90_000),
  tokensOut: Math.round(usd * 9_000),
  turns: runs * 12,
  cappedTurns: 0,
  quotaDelta: { "5h": quota, weekly: quota === null ? null : quota / 4 },
});

function week(i: number): DashboardWeek {
  const start = new Date(Date.UTC(2026, 8, 14 + 7 * i)).toISOString();
  const end = new Date(Date.UTC(2026, 8, 21 + 7 * i)).toISOString();
  const build = cost(2 + (i % 3), 1.2 + i * 0.4, 6 + i);
  const refine = cost(1 + (i % 2), 0.3 + i * 0.05, 2);
  const review = cost(1, 0.2, 1);
  // AI-676: one epic breakdown chat turn in three is cut off at its output cap.
  const epicChat = { ...cost(3, 0.9, null), cappedTurns: i % 3 === 0 ? 1 : 0 };
  const byStep = STEPS.map((step) => {
    const c = { build, refine, review, "epic-chat": epicChat }[step as "build"] ?? cost(0, 0, null);
    return { ...c, step };
  });
  const total = cost(
    build.runs + refine.runs + review.runs,
    build.estimatedCostUsd + refine.estimatedCostUsd + review.estimatedCostUsd,
    9 + i,
  );
  return {
    start,
    end,
    ticketsByStage: {
      backlog: 6 + (i % 3),
      ready: 3,
      in_progress: 1 + (i % 2),
      ready_for_review: i % 3 === 0 ? 2 : 1,
      verifying: 0,
      done: 4 + i * 2,
      cancelled: 1,
    },
    leadTimeHours: { median: 6 + (i % 4) * 2, p90: 20 + (i % 3) * 6, count: 2 },
    reworks: i % 3 === 1 ? 2 : i % 2,
    ciGreenFirstTry: { green: 2 + (i % 2), known: 3, rate: (2 + (i % 2)) / 3 },
    reviewBlockers: i % 4 === 2 ? 2 : 0,
    cost: total,
    byStep,
    bySize: [
      { ...cost(build.runs, build.estimatedCostUsd, 6 + i), size: "M" },
      { ...cost(refine.runs + review.runs, refine.estimatedCostUsd + 0.2, 3), size: "S" },
      { ...cost(0, 0, null), size: "L" },
      { ...cost(0, 0, null), size: "unsized" },
    ],
    // AI-1067: the weekly outcome numbers; AI-1198: bugs counted from their source tickets.
    outcomes: {
      cleanMergeShare: { value: 0.75, gap: null },
      fixTasksPerPr: { value: 0.5, gap: null },
      postDeployFailures: { value: i % 2, gap: null },
      bugsFromMerged: { value: i % 3, gap: null },
      reverts: { value: 0, gap: null },
      readyToMergedHours: { value: 6 + (i % 4) * 2, gap: null },
      costPerMerged: { value: 1.4, gap: null },
    },
  };
}

const weeks = Array.from({ length: 8 }, (_, i) => week(i));
export const DASHBOARD: ProjectDashboard = {
  projectId: "ai",
  key: "AI",
  from: weeks[0]!.start,
  to: weeks.at(-1)!.end,
  weeks,
  expensiveRuns: [
    ...[
      ["AI-7", "build", 4.12],
      ["AI-3", "build", 3.4],
      ["AI-1", "refine", 0.92],
    ].map(([ticketKey, step, costUsd], i) => ({
      id: `run-${i + 1}`,
      projectId: "ai",
      ticketId: `ticket-${i + 1}`,
      ticketKey: ticketKey as string,
      verifyTicketKeys: [],
      step: step as RunStep,
      costUsd: costUsd as number,
      costIsEstimate: true,
      endedAt: new Date(Date.UTC(2026, 10, 3 - i)).toISOString(),
    })),
    // AI-623: a post-deploy check names the tickets it verified.
    {
      id: "run-4",
      projectId: "ai",
      ticketId: null,
      ticketKey: null,
      verifyTicketKeys: ["AI-3", "AI-1"],
      step: "verify",
      costUsd: 0.41,
      costIsEstimate: true,
      endedAt: new Date(Date.UTC(2026, 10, 1)).toISOString(),
    },
  ],
  partial: ["reworks"],
  // AI-1060: 14 days of GitHub calls and agent task minutes, a quiet weekend in the middle.
  usage: Array.from({ length: 14 }, (_, i) => ({
    day: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
    codeHostCalls: [5, 6].includes(i % 7) ? 120 : 900 + i * 40,
    agentMinutes: [5, 6].includes(i % 7) ? 4 : 60 + (i % 5) * 15,
  })),
  // AI-1258: scorer pass rates, a week with no grades, and one failed grade.
  scorers: {
    rates: [
      {
        scorer: "code_quality",
        step: "build",
        weeks: weeks.map((_, i) =>
          i === 2
            ? { graded: 0, passed: 0, rate: null, read: true }
            : { graded: 4, passed: 3, rate: 0.75, read: true },
        ),
      },
      {
        scorer: "efficiency",
        step: "refine",
        weeks: weeks.map(() => ({ graded: 2, passed: 2, rate: 1, read: true })),
      },
    ],
    failed: [
      {
        runId: "run-1",
        projectId: "ai",
        ticketKey: "AI-7",
        step: "build",
        scorer: "code_quality",
        label: "messy",
        score: 0.4,
        passMark: 0.7,
        endedAt: new Date(Date.UTC(2026, 10, 3)).toISOString(),
      },
    ],
    failedTotal: 1,
  },
  // AI-942: the factory trend, one figure each way, and two improvements.
  factory: {
    from: new Date(Date.UTC(2026, 7, 10)).toISOString(),
    to: new Date(Date.UTC(2026, 10, 2)).toISOString(),
    weekStarts: Array.from({ length: 12 }, (_, i) =>
      new Date(Date.UTC(2026, 7, 10 + i * 7)).toISOString(),
    ),
    figures: [
      {
        figure: "ciGreenFirstTry",
        better: "higher",
        weeks: [0.5, 0.55, 0.6, 0.5, 0.6, 0.65, 0.7, 0.75, 0.7, 0.8, 0.85, 0.8],
        direction: "better",
        target: { value: 0.8, met: true },
      },
      {
        figure: "reviewBlockers",
        better: "lower",
        weeks: [3, 2, 3, 3, 2, 3, 3, 2, 3, 3, 3, 2],
        direction: "flat",
        target: null,
      },
      {
        figure: "reworks",
        better: "lower",
        weeks: [1, 0, 1, 1, 0, 1, 2, 2, 1, 3, 2, 2],
        direction: "worse",
        target: null,
      },
      {
        figure: "failedTasks",
        better: "lower",
        weeks: [4, 3, 5, 4, 3, 2, 2, 1, 2, 1, 1, 0],
        direction: "better",
        target: null,
      },
      {
        figure: "costPerDone",
        better: "lower",
        weeks: [null, 1.2, 1.1, 1.3, 1.0, 0.9, 0.95, 0.8, 0.85, 0.8, 0.75, 0.7],
        direction: "better",
        target: null,
      },
      {
        figure: "needsYouPerTicket",
        better: "lower",
        weeks: [null, 0.8, 0.9, 0.7, 0.75, 0.6, 0.5, 0.55, 0.4, 0.45, 0.35, 0.3],
        direction: "better",
        target: null,
      },
    ],
    failedByCause: [
      { cause: "checks_failed", count: 14 },
      { cause: "timeout", count: 9 },
      { cause: "unknown", count: 5 },
    ],
    improvements: [
      {
        id: "fix-t9",
        projectId: "ai",
        sourceProjectId: "ai",
        source: "platform_fix",
        configChangeId: null,
        ticketId: "t9",
        ticketKey: "AI-900",
        pullRequest: { repo: "example/repo", number: 1040 },
        signal: { kind: "failure_signature", signature: "timeout-0a1b2c3d" },
        mergedAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
        before: {
          from: new Date(Date.UTC(2026, 8, 17)).toISOString(),
          to: new Date(Date.UTC(2026, 9, 1)).toISOString(),
          count: 6,
          total: 40,
          complete: true,
        },
        after: {
          from: new Date(Date.UTC(2026, 9, 1)).toISOString(),
          to: new Date(Date.UTC(2026, 9, 15)).toISOString(),
          count: 1,
          total: 38,
          complete: true,
        },
        dueAt: null,
        extended: false,
        verdict: "helped",
        decidedAt: new Date(Date.UTC(2026, 9, 15)).toISOString(),
      },
      {
        id: "config-c4",
        projectId: "ai",
        sourceProjectId: "ai",
        source: "config_proposal",
        configChangeId: "c4",
        ticketId: null,
        ticketKey: null,
        pullRequest: { repo: "example/repo", number: 1071 },
        signal: { kind: "task_cause", step: "build", cause: "ci-red-first-try" },
        mergedAt: new Date(Date.UTC(2026, 9, 25)).toISOString(),
        before: {
          from: new Date(Date.UTC(2026, 9, 11)).toISOString(),
          to: new Date(Date.UTC(2026, 9, 25)).toISOString(),
          count: 7,
          total: 30,
          complete: true,
        },
        after: null,
        dueAt: new Date(Date.UTC(2026, 10, 8)).toISOString(),
        extended: false,
        verdict: null,
        decidedAt: null,
      },
    ],
  },
};

/** AI-200: a fixed DORA report, so the panel shows its four metrics, not the empty state. */
const dist = (median: number | null, p90: number | null, count: number) => ({ median, p90, count });
export const DORA = {
  projectKey: "AI",
  windows: [30, 90].map((days) => ({
    days,
    from: new Date(Date.UTC(2026, 10, 4) - days * 86_400_000).toISOString(),
    to: new Date(Date.UTC(2026, 10, 4)).toISOString(),
    metrics: {
      deployments: days === 30 ? 18 : 51,
      deployFrequency:
        days === 30 ? { perDay: 0.6, perWeek: 4.2 } : { perDay: 0.57, perWeek: 3.97 },
      leadTimeHours: dist(null, null, 0),
      changeFailureRate: days === 30 ? 0.111 : 0.098,
      failedDeployments: days === 30 ? 2 : 5,
      timeToRestoreHours: { ...dist(0.75, 1.5, days === 30 ? 2 : 5), open: 0 },
      ignored: 0,
    },
  })),
  leadTimeMeasured: false,
  latestGood: { gitSha: "b".repeat(40), finishedAt: "2026-11-03T18:00:00.000Z" },
  partial: false,
};

/** Where every chart draws: surfaces, legends and axis ticks, rounded to whole pixels. */
const chartLayout = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll(
        ".recharts-surface, .recharts-legend-wrapper, .recharts-cartesian-axis-tick",
      ),
    ]
      .map((el) => {
        const r = el.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height].map(Math.round).join(",");
      })
      .join(";"),
  );

/**
 * AI-274: the charts lay out in two passes (ResponsiveContainer measures its box, then Recharts
 * measures the legend and shrinks the plot). A full-page capture resizes the page while it
 * shoots, so on a busy runner a chart could settle with the plot sized for a two-line legend
 * (2% of pixels off). Instead: fonts loaded, the viewport already as tall as the page (the
 * capture resizes nothing), and every chart's layout unchanged across several frames.
 */
export async function settleCharts(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  // The config's width; only the height grows to the page's.
  const width = page.viewportSize()!.width;
  const pageHeight = () => page.evaluate(() => document.documentElement.scrollHeight);
  for (let i = 0; i < 5; i++) {
    const height = await pageHeight();
    if (page.viewportSize()?.height === height) break;
    await page.setViewportSize({ width, height });
  }
  expect(page.viewportSize()?.height, "viewport never matched the page height").toBe(
    await pageHeight(),
  );
  await waitForStableCharts(page);
}

/** Every chart's layout unchanged across several frames, at the current viewport (AI-274). */
export async function waitForStableCharts(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  let last = "";
  let same = 0;
  for (let i = 0; i < 50 && same < 3; i++) {
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const now = await chartLayout(page);
    same = now === last ? same + 1 : 0;
    last = now;
  }
  expect(same, "chart layout still moving after 50 frame pairs").toBe(3);
}

/**
 * AI-367: Recharts measures each tick label once and caches the width, so a chart that draws
 * before the bundled fonts load keeps fallback-font widths and can drop a different tick.
 * `document.fonts.ready` can resolve before a face starts loading, so load both faces outright.
 */
async function loadFonts(page: Page) {
  await page.evaluate(() =>
    Promise.all([
      document.fonts.load('12px "Inter Variable"'),
      document.fonts.load('12px "Geist Mono Variable"'),
    ]),
  );
}

/**
 * Serves the fixed dashboard and DORA report for AI and for All projects, each only once the
 * fonts have loaded, so the charts first measure their labels in Inter (`loadFonts`).
 */
export async function mockDashboards(page: Page) {
  const serve = (json: unknown) => async (route: Route) => {
    await loadFonts(page);
    await route.fulfill({ json });
  };
  await page.route("**/api/projects/ai/dashboard*", serve(DASHBOARD));
  await page.route("**/api/projects/ai/dora", serve(DORA));
  // All projects: the same figures, with AI as its one project (extra fields are ignored).
  // AI-1060: plus the platform's GitHub calls (work done for no project).
  await page.route(
    "**/api/dashboard*",
    serve({
      ...DASHBOARD,
      projects: [DASHBOARD],
      platformUsage: DASHBOARD.usage.map((u) => ({ ...u, codeHostCalls: 300, agentMinutes: 0 })),
    }),
  );
}
