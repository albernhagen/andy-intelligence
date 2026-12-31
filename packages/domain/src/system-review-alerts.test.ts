import {
  InMemoryRunStore,
  InMemorySystemReviewStore,
  InMemoryWorkTracker,
  type Project,
  type Run,
  type SystemReviewFinding,
  type SystemReviewRun,
} from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SystemReviewAlertsReader, systemReviewAlerts } from "./system-review-alerts";
import { projectSystemReviews } from "./system-reviews-page";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();

const project = (over: Partial<Project> = {}) =>
  ({
    id: "p1",
    key: "P",
    name: "Proj",
    repos: ["o/r"],
    enabled: true,
    paused: false,
    systemReviews: { architecture: true, design: true, product: true, audit: true },
    ...over,
  }) as Project;

const finding = (over: Partial<SystemReviewFinding> = {}): SystemReviewFinding => ({
  id: "architecture-1",
  severity: "high",
  title: "Firestore types outside the store",
  evidence: "",
  status: "open",
  ticketKey: null,
  reason: null,
  ...over,
});

const weekly = (week: string, ranAt: string, findings: SystemReviewFinding[] = []) =>
  systemReviewRun({
    id: `weekly-architecture-${week}`,
    type: "architecture",
    ranAt,
    verdict: findings.length ? "concerns" : "pass",
    source: { kind: "weekly_review", week, runId: `r-${week}` },
    coverage: [],
    findings,
    severityCounts: { critical: 0, high: findings.length, medium: 0, low: 0 },
    findingsTotal: findings.length,
  });

const security = (ranAt: string, over: Partial<SystemReviewRun> = {}) =>
  systemReviewRun({ id: `security-o-r-${ranAt.slice(0, 10)}`, ranAt, ...over });

const task = (over: Partial<Run>) =>
  ({
    id: "t1",
    step: "architecture-review",
    status: "failed",
    endedAt: daysAgo(1),
    error: "boom",
    ...over,
  }) as Run;

function alertsOf(
  p: Project,
  runs: SystemReviewRun[],
  tasks: Run[] = [],
  active: ReadonlySet<string> = new Set(),
) {
  const sorted = [...runs].sort((a, b) => b.ranAt.localeCompare(a.ranAt));
  return systemReviewAlerts(
    p,
    projectSystemReviews(p, sorted, NOW.getTime()),
    sorted,
    tasks,
    NOW.getTime(),
    active,
  );
}

describe("review alerts in Needs-you (AI-591)", () => {
  it("GivenASecurityReview20DaysOld_WhenRead_ThenAStaleRowSaysHowOldWithTheWorkflowLink", () => {
    const [row] = alertsOf(project(), [security(daysAgo(20))]);

    expect(row).toMatchObject({
      id: "review:p1:security:stale",
      kind: "stale",
      type: "security",
      headline: "Security review is 20 days old",
      runNow: false,
      href: "/p/p1/reviews#review-security",
      start: { external: true },
    });
    expect(row!.nextStep).toContain("Security: system review");
  });

  it("GivenRunsWithinTwoWeeksOrNeverRun_WhenRead_ThenNoStaleRow", () => {
    expect(alertsOf(project(), [security(daysAgo(14)), weekly("2026-12-07", daysAgo(2))])).toEqual(
      [],
    );
    expect(alertsOf(project(), [])).toEqual([]);
  });

  it("GivenAStaleWeeklyType_WhenRead_ThenItsRowOffersRunNow", () => {
    const [row] = alertsOf(project(), [weekly("2026-11-16", daysAgo(22))]);

    expect(row).toMatchObject({ kind: "stale", type: "architecture", runNow: true });
    expect(row!.nextStep).toContain("Run now");
  });

  it("GivenTheTypesSwitchOffOrAPausedProject_WhenRead_ThenNoRows", () => {
    const runs = [weekly("2026-11-16", daysAgo(22)), security(daysAgo(30))];
    const off = project({
      systemReviews: { architecture: false, design: true, product: true, audit: true },
    });

    expect(alertsOf(off, runs).map((a) => a.type)).toEqual(["security"]);
    expect(alertsOf(project({ paused: true }), runs)).toEqual([]);
  });

  it("GivenAFailedWeeklyTaskAfterTheLastRun_WhenRead_ThenAFailedRowQuotesItInsteadOfStale", () => {
    const rows = alertsOf(
      project(),
      [weekly("2026-11-16", daysAgo(22))],
      [task({ id: "t9", error: "turn cap reached" })],
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "failed",
      failedRunId: "t9",
      runNow: true,
      since: daysAgo(1),
    });
    expect(rows[0]!.reason).toContain("turn cap reached");
    expect(rows[0]!.reason).toContain(day(daysAgo(22)));
  });

  it("GivenARetryInFlight_WhenRead_ThenNoFailedOrStaleRowForThatType", () => {
    const runs = [weekly("2026-11-16", daysAgo(22))];
    const rows = alertsOf(project(), runs, [task({})], new Set(["architecture-review"]));

    expect(rows).toEqual([]);
  });

  it("GivenANotApplicableWeekAfterAnOpenHighFinding_WhenRead_ThenTheFindingStillShows", () => {
    const na = systemReviewRun({
      ...weekly("2026-12-07", daysAgo(1)),
      verdict: "not_applicable",
      summary: "Not applicable: no brief",
    });
    const rows = alertsOf(project(), [weekly("2026-11-30", daysAgo(9), [finding()]), na]);

    expect(rows.map((r) => r.kind)).toEqual(["findings"]);
    expect(rows[0]!.since).toBe(daysAgo(9));
  });

  it("GivenAWeekSkippedAfterAnOldReview_WhenRead_ThenNoStaleRowAndItsOldFindingStillShows", () => {
    const skipped = systemReviewRun({
      ...weekly("2026-12-07", daysAgo(1)),
      verdict: "skipped",
      summary: "No changes this week.",
      source: { kind: "weekly_review", week: "2026-12-07", runId: null },
    });
    const old = weekly("2026-11-16", daysAgo(22), [finding()]);

    const rows = alertsOf(project(), [old, skipped]);
    expect(rows.map((r) => r.kind)).toEqual(["findings"]);
    expect(rows[0]!.since).toBe(daysAgo(22));
    // A failed Run now names the last review that ran, not the skipped week.
    const [failed] = alertsOf(project(), [old, skipped], [task({ endedAt: daysAgo(0) })]);
    expect(failed!.reason).toContain(day(daysAgo(22)));
  });

  it("GivenThisWeeksWeeklyRunLanded_WhenRead_ThenItsCardOffersNoRunNow", () => {
    const page = projectSystemReviews(project(), [weekly("2026-12-07", daysAgo(1))], NOW.getTime());
    const byType = Object.fromEntries(page.types.map((t) => [t.type, t.runNow]));

    expect(byType).toEqual({
      architecture: false,
      security: false,
      design: true,
      product: true,
      audit: true,
    });
  });

  it("GivenAFailureOlderThanTheLastRunOrFollowedByASuccess_WhenRead_ThenNoFailedRow", () => {
    const runs = [weekly("2026-12-07", daysAgo(1))];

    expect(alertsOf(project(), runs, [task({ endedAt: daysAgo(2) })])).toEqual([]);
    expect(
      alertsOf(
        project(),
        [],
        [
          task({ id: "ok", status: "succeeded", endedAt: daysAgo(1) }),
          task({ id: "bad", endedAt: daysAgo(2) }),
        ],
      ),
    ).toEqual([]);
  });

  it("GivenASecurityRunBelowItsCoverageFloor_WhenRead_ThenAFailedRowSaysWhatItRead", () => {
    const shallow = security(daysAgo(2), {
      coverage: [{ scope: "server", label: "server files", required: 10, read: 5, floor: 0.8 }],
    });
    const [row] = alertsOf(project(), [shallow, security(daysAgo(9))]);

    expect(row).toMatchObject({ kind: "failed", type: "security", failedRunId: null });
    expect(row!.reason).toContain("read 5 of 10 server files (50%), under the 80% floor");
    expect(row!.reason).toContain(`The last good security review ran on ${day(daysAgo(9))}`);
  });

  it("GivenAHighFindingReportedWeekAfterWeek_WhenRead_ThenItSurfacesFromItsFirstReport", () => {
    const f = finding();
    const runs = [
      weekly("2026-11-30", daysAgo(9), [f]),
      weekly("2026-12-07", daysAgo(2), [
        finding({ id: "architecture-2" }),
        finding({ id: "x", severity: "low", title: "Low" }),
      ]),
    ];

    const [row] = alertsOf(project(), runs);

    expect(row).toMatchObject({
      id: "review:p1:architecture:findings",
      kind: "findings",
      headline: "1 architecture finding open over 7 days",
      since: daysAgo(9),
    });
    expect(row!.reason).toContain("high: Firestore types outside the store");
  });

  it("GivenAHighFindingNewThisWeekOrDecided_WhenRead_ThenNoFindingsRow", () => {
    expect(alertsOf(project(), [weekly("2026-12-07", daysAgo(2), [finding()])])).toEqual([]);
    const decided = [
      weekly("2026-11-30", daysAgo(9), [finding()]),
      weekly("2026-12-07", daysAgo(2), [finding({ status: "dismissed", reason: "fine" })]),
    ];
    expect(alertsOf(project(), decided)).toEqual([]);
  });

  it("GivenASecurityRiskOpenAcrossMergedReviews_WhenRead_ThenItMatchesByRiskId", () => {
    const risk = { ...finding({ id: "R-AI-9", severity: "critical" }), title: "Old wording" };
    const runs = [
      security(daysAgo(12), { findings: [risk] }),
      security(daysAgo(3), { findings: [{ ...risk, title: "New wording" }] }),
    ];

    const [row] = alertsOf(project(), runs);

    expect(row).toMatchObject({ kind: "findings", type: "security", since: daysAgo(12) });
  });
});

describe("SystemReviewAlertsReader", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemorySystemReviewStore;
  let now: Date;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = NOW;
    tracker = new InMemoryWorkTracker(() => now);
    store = new InMemorySystemReviewStore();
  });

  it("GivenAStaleReview_WhenReadTwiceInAMinute_ThenTheStoreIsReadOnceUntilInvalidated", async () => {
    const p = await tracker.createProject({ name: "Trail", key: "TRL", repos: ["o/r"] });
    await store.put(security(daysAgo(20), { projectId: p.id }));
    const list = vi.spyOn(store, "list");
    const reader = new SystemReviewAlertsReader({
      tracker,
      store,
      runs: new InMemoryRunStore(() => now),
      now: () => now,
    });

    expect((await reader.read()).map((a) => a.id)).toEqual([`review:${p.id}:security:stale`]);
    await reader.read();
    expect(list).toHaveBeenCalledTimes(1);

    reader.invalidate();
    await reader.read();
    expect(list).toHaveBeenCalledTimes(2);
    expect(await reader.read(async () => false)).toEqual([]);
  });

  it("GivenALoadInFlight_WhenInvalidatedMidway_ThenItsOldResultIsNeitherCachedNorServedAfter", async () => {
    const p = await tracker.createProject({ name: "Trail", key: "TRL", repos: ["o/r"] });
    await store.put(security(daysAgo(20), { projectId: p.id }));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const realList = store.list.bind(store);
    // The first read takes its snapshot, then waits: the change lands while it is in flight.
    const list = vi.spyOn(store, "list").mockImplementationOnce(async (...args) => {
      const snapshot = await realList(...args);
      await gate;
      return snapshot;
    });
    const reader = new SystemReviewAlertsReader({
      tracker,
      store,
      runs: new InMemoryRunStore(() => now),
      now: () => now,
    });

    const before = reader.read();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await store.put(security(daysAgo(1), { projectId: p.id }));
    reader.invalidate();
    const after = reader.read();
    release();

    expect((await before).map((a) => a.kind)).toEqual(["stale"]);
    expect(await after).toEqual([]);
    expect(await reader.read()).toEqual([]);
  });

  it("GivenAStoreThatFails_WhenRead_ThenThatProjectIsLeftOutAndNothingThrows", async () => {
    await tracker.createProject({ name: "Trail", key: "TRL", repos: ["o/r"] });
    vi.spyOn(store, "list").mockRejectedValue(new Error("down"));
    const reader = new SystemReviewAlertsReader({
      tracker,
      store,
      runs: new InMemoryRunStore(() => now),
      now: () => now,
    });

    expect(await reader.read()).toEqual([]);
  });
});

function day(iso: string) {
  return iso.slice(0, 10);
}
