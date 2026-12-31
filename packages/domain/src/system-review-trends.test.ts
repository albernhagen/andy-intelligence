import type { SystemReviewFinding, SystemReviewRun } from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { openAt, reviewTrend } from "./system-review-trends";

// A Sunday noon: its week starts Monday 2026-11-30.
const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();

const finding = (over: Partial<SystemReviewFinding>): SystemReviewFinding => ({
  id: "x",
  severity: "high",
  title: "X",
  evidence: "",
  status: "open",
  ticketKey: null,
  reason: null,
  ...over,
});

const weekly = (id: string, ranAt: string, findings: SystemReviewFinding[]): SystemReviewRun =>
  systemReviewRun({
    id,
    type: "architecture",
    ranAt,
    verdict: findings.length ? "concerns" : "pass",
    source: { kind: "weekly_review", week: ranAt.slice(0, 10), runId: null },
    findings,
    severityCounts: {
      critical: 0,
      high: findings.filter((f) => f.severity === "high").length,
      medium: findings.filter((f) => f.severity === "medium").length,
      low: findings.filter((f) => f.severity === "low").length,
    },
    findingsTotal: findings.length,
  });

describe("reviewTrend", () => {
  it("GivenASkippedWeek_WhenTrended_ThenItsVerdictShowsAndOpenFindingsCarryOver", () => {
    const older = weekly("w1", daysAgo(15), [finding({})]);
    const newer = weekly("w2", daysAgo(8), [finding({})]);
    const skip: SystemReviewRun = { ...weekly("w3", daysAgo(1), []), verdict: "skipped" };

    expect(reviewTrend([newer], NOW, [skip])).toBeNull();
    const trend = reviewTrend([newer, older], NOW, [skip])!;
    expect(trend.weeks.at(-1)).toMatchObject({
      open: { critical: 0, high: 1, medium: 0, low: 0 },
      opened: 0,
      closed: 0,
      runs: 0,
      verdict: "skipped",
    });
    expect(trend.weeks.at(-2)?.verdict).toBe("concerns");
    expect(trend.meanOpenAgeDays).toBe(15);
  });

  it("GivenOneRun_WhenTrended_ThenNullBecauseTrendsStartAfterTheSecond", () => {
    expect(reviewTrend([weekly("a", daysAgo(1), [])], NOW)).toBeNull();
  });

  it("GivenTwoWeeklyRuns_WhenTrended_ThenTwelveWeeksWithOpenOpenedClosedAndVerdicts", () => {
    const older = weekly("w1", daysAgo(8), [
      finding({ id: "architecture-1", title: "Two schedulers" }),
      finding({ id: "architecture-2", title: "Leaky port", severity: "medium" }),
    ]);
    // A week later: one repeated (same title, new id), one gone, one new.
    const newer = weekly("w2", daysAgo(1), [
      finding({ id: "architecture-1", title: "Leaky port", severity: "medium" }),
      finding({ id: "architecture-2", title: "No cap", severity: "low" }),
    ]);
    const trend = reviewTrend([newer, older], NOW)!;

    expect(trend.weeks).toHaveLength(12);
    expect(trend.weeks.at(-1)?.week).toBe("2026-11-30");
    expect(trend.weeks.at(-2)?.week).toBe("2026-11-23");
    expect(trend.weeks[0]).toMatchObject({ open: null, opened: 0, closed: 0, runs: 0 });
    expect(trend.weeks.at(-2)).toMatchObject({
      open: { critical: 0, high: 1, medium: 1, low: 0 },
      opened: 2,
      closed: 0,
      runs: 1,
      verdict: "concerns",
    });
    expect(trend.weeks.at(-1)).toMatchObject({
      open: { critical: 0, high: 0, medium: 1, low: 1 },
      opened: 1,
      closed: 1,
      verdict: "concerns",
    });
    // "Leaky port" first reported 8 days ago, "No cap" 1 day ago.
    expect(trend.meanOpenAgeDays).toBe(4.5);
  });

  it("GivenAFindingDecidedThisWeek_WhenTrended_ThenOpenAtLastWeeksEndAndClosedThisWeek", () => {
    const older = weekly("w1", daysAgo(9), []);
    const run = weekly("w2", daysAgo(8), [
      finding({ status: "dismissed", reason: "fine", decidedAt: daysAgo(2) }),
    ]);
    const trend = reviewTrend([run, older], NOW)!;
    expect(trend.weeks.at(-2)?.open?.high).toBe(1);
    expect(trend.weeks.at(-1)).toMatchObject({
      open: { critical: 0, high: 0, medium: 0, low: 0 },
      opened: 0,
      closed: 1,
      verdict: null,
    });
    expect(trend.meanOpenAgeDays).toBeNull();
  });

  it("GivenSecurityRunsOfTheSameRisk_WhenTrended_ThenMatchedByRiskIdNotCountedTwice", () => {
    const sec = (n: number, ranAt: string, title: string) =>
      systemReviewRun({
        id: `security-o-r-${n}`,
        ranAt,
        findings: [finding({ id: "R1", title })],
        severityCounts: { critical: 0, high: 1, medium: 0, low: 0 },
        findingsTotal: 1,
      });
    const trend = reviewTrend(
      [sec(2, daysAgo(1), "Reworded"), sec(1, daysAgo(15), "Broad token")],
      NOW,
    )!;
    expect(trend.weeks.at(-1)).toMatchObject({ opened: 0, closed: 0 });
    expect(trend.weeks.at(-3)).toMatchObject({ opened: 1 });
    expect(trend.meanOpenAgeDays).toBe(15);
  });
  it("GivenSecurityRunsOfTwoRepos_WhenTrended_ThenEachRepoIsItsOwnChainAndOpenAddsUp", () => {
    const sec = (repo: string, n: number, ranAt: string, ids: string[]) =>
      systemReviewRun({
        id: `security-${repo}-${n}`,
        ranAt,
        source: {
          kind: "security_review_pr",
          repo: `o/${repo}`,
          number: n,
          url: `https://github.com/o/${repo}/pull/${n}`,
          mergeSha: "a".repeat(40),
        },
        findings: ids.map((id) => finding({ id, title: id })),
        severityCounts: { critical: 0, high: ids.length, medium: 0, low: 0 },
        findingsTotal: ids.length,
      });
    const trend = reviewTrend(
      [
        sec("b", 2, daysAgo(1), ["RB1"]),
        sec("a", 2, daysAgo(2), ["RA1"]),
        sec("b", 1, daysAgo(8), ["RB1"]),
        sec("a", 1, daysAgo(9), ["RA1", "RA2"]),
      ],
      NOW,
    )!;
    expect(trend.weeks.at(-2)).toMatchObject({ open: { high: 3 }, opened: 3, closed: 0 });
    // Same risks again in each repo, RA2 gone: nothing new, one closed.
    expect(trend.weeks.at(-1)).toMatchObject({ open: { high: 2 }, opened: 0, closed: 1, runs: 2 });
    // RB1 first seen 8 days ago, RA1 9 days ago.
    expect(trend.meanOpenAgeDays).toBe(8.5);
  });
});

describe("openAt", () => {
  it("GivenADecisionWithNoTime_WhenRead_ThenItCountsAsDecidedThroughout", () => {
    const run = weekly("w", daysAgo(3), [
      finding({ status: "ticketed", ticketKey: "P-1" }),
      finding({ id: "y", severity: "low" }),
    ]);
    expect(openAt(run, NOW - 10 * DAY)).toEqual({ critical: 0, high: 0, medium: 0, low: 1 });
  });
});
