import {
  SYSTEM_REVIEW_TREND_WEEKS,
  type SeverityCounts,
  type SystemReviewFinding,
  type SystemReviewRun,
  type SystemReviewTrend,
  type SystemReviewTrendWeek,
} from "@andy/contracts";
import { weekOf } from "./weekly-reviews";

/**
 * Review trends (AI-592, epic AI-580): per review type, the last 12 weeks of open findings by
 * severity, findings opened and closed, and verdicts, plus the mean age of what is open now, all
 * read from the stored runs (ADR-0218). The Reviews page charts it and MCP `system_reviews`
 * returns it. Pure.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

const total = (c: SeverityCounts) => c.critical + c.high + c.medium + c.low;

/** How a finding is matched across runs: a security risk keeps its id; others by title. */
function findingKey(run: SystemReviewRun, f: SystemReviewFinding): string {
  return run.source.kind === "security_review_pr"
    ? `id:${f.id}`
    : `title:${f.title.trim().toLowerCase()}`;
}

/** Open findings of a run as of `cutoffMs`: decisions made after it still count as open. */
export function openAt(run: SystemReviewRun, cutoffMs: number): SeverityCounts {
  const out = { ...run.severityCounts };
  for (const f of run.findings) {
    if (f.status === "open") continue;
    const decided = f.decidedAt ? Date.parse(f.decidedAt) : null;
    // A decision with no time (mirrored milestone findings, older records) counts throughout.
    if (decided === null || decided <= cutoffMs) out[f.severity] = Math.max(0, out[f.severity] - 1);
  }
  return out;
}

/** Findings `run` reported that `previous` didn't; unlisted ones (past the cap) count as new. */
function newFindings(run: SystemReviewRun, previous: SystemReviewRun | null): number {
  if (!previous) return run.findingsTotal;
  const before = new Set(previous.findings.map((f) => findingKey(previous, f)));
  const repeated = run.findings.filter((f) => before.has(findingKey(run, f))).length;
  return Math.max(0, run.findingsTotal - repeated);
}

/**
 * A run's chain: each repo's security review is its own (risk ids are per repo); every other
 * source of a type is one chain, since each run reviews the whole project.
 */
const chainOf = (run: SystemReviewRun) =>
  run.source.kind === "security_review_pr" ? `security:${run.source.repo}` : "project";

/** Runs grouped by chain, each newest first. */
function chains(newestFirst: readonly SystemReviewRun[]): SystemReviewRun[][] {
  const by = new Map<string, SystemReviewRun[]>();
  for (const r of newestFirst) by.set(chainOf(r), [...(by.get(chainOf(r)) ?? []), r]);
  return [...by.values()];
}

/** Days since each open listed finding of a chain's newest run was first reported in that chain. */
function openAges(chain: readonly SystemReviewRun[], nowMs: number): number[] {
  const [latest, ...older] = chain;
  if (!latest) return [];
  const olderKeys = older.map((r) => ({
    ranAt: r.ranAt,
    keys: new Set(r.findings.map((f) => findingKey(r, f))),
  }));
  return latest.findings
    .filter((f) => f.status === "open")
    .map((f) => {
      const key = findingKey(latest, f);
      let first = latest.ranAt;
      for (const run of olderKeys) {
        if (!run.keys.has(key)) break;
        first = run.ranAt;
      }
      return Math.max(0, nowMs - Date.parse(first)) / DAY_MS;
    });
}

const sum = (a: SeverityCounts, b: SeverityCounts): SeverityCounts => ({
  critical: a.critical + b.critical,
  high: a.high + b.high,
  medium: a.medium + b.medium,
  low: a.low + b.low,
});

/**
 * One review type's trend from its runs, newest first (security runs already carrying decisions
 * from the same repo's previous run, as the page shows them): null with fewer than two runs, since
 * a trend starts after the second. Open findings add up each chain's newest run (one per security
 * repo); new findings and ages compare a run only with the run before it in its own chain.
 * `skipped` weeks (AI-1508) reviewed nothing, so they only give their own week its verdict.
 */
export function reviewTrend(
  newestFirst: readonly SystemReviewRun[],
  nowMs: number,
  skipped: readonly SystemReviewRun[] = [],
): SystemReviewTrend | null {
  if (newestFirst.length < 2) return null;
  const grouped = chains(newestFirst);
  const timed = grouped.map((chain) =>
    chain.map((r, i) => ({ r, ms: Date.parse(r.ranAt), previous: chain[i + 1] ?? null })),
  );
  const all = timed.flat().sort((a, b) => b.ms - a.ms);

  const thisWeek = Date.parse(`${weekOf(new Date(nowMs))}T00:00:00.000Z`);
  const openTotalBy = (endMs: number): SeverityCounts | null => {
    let out: SeverityCounts | null = null;
    for (const chain of timed) {
      const run = chain.find((t) => t.ms < endMs)?.r;
      if (run)
        out = sum(
          out ?? { critical: 0, high: 0, medium: 0, low: 0 },
          openAt(run, Math.min(endMs, nowMs)),
        );
    }
    return out;
  };

  const wasSkipped = (start: number, end: number) =>
    skipped.some((r) => Date.parse(r.ranAt) >= start && Date.parse(r.ranAt) < end);

  const out: SystemReviewTrendWeek[] = [];
  for (let k = SYSTEM_REVIEW_TREND_WEEKS - 1; k >= 0; k--) {
    const start = thisWeek - k * WEEK_MS;
    const end = start + WEEK_MS;
    const inWeek = all.filter((t) => t.ms >= start && t.ms < end);
    const opened = inWeek.reduce((n, t) => n + newFindings(t.r, t.previous), 0);
    const open = openTotalBy(end);
    const before = openTotalBy(start);
    const closed = open ? Math.max(0, (before ? total(before) : 0) + opened - total(open)) : 0;
    out.push({
      week: new Date(start).toISOString().slice(0, 10),
      open,
      opened,
      closed,
      runs: inWeek.length,
      verdict: inWeek[0]?.r.verdict ?? (wasSkipped(start, end) ? "skipped" : null),
    });
  }
  const ages = grouped.flatMap((chain) => openAges(chain, nowMs));
  const meanOpenAgeDays =
    ages.length === 0
      ? null
      : Math.round((ages.reduce((a, b) => a + b, 0) / ages.length) * 10) / 10;
  return { weeks: out, meanOpenAgeDays };
}
