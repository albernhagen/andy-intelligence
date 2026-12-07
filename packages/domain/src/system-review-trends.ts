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

/** Mean days since each open listed finding of the newest run was first reported; null: none. */
function meanOpenAge(newestFirst: readonly SystemReviewRun[], nowMs: number): number | null {
  const [latest, ...older] = newestFirst;
  if (!latest) return null;
  const open = latest.findings.filter((f) => f.status === "open");
  if (open.length === 0) return null;
  const olderKeys = older.map((r) => ({
    ranAt: r.ranAt,
    keys: new Set(r.findings.map((f) => findingKey(r, f))),
  }));
  const ages = open.map((f) => {
    const key = findingKey(latest, f);
    let first = latest.ranAt;
    for (const run of olderKeys) {
      if (!run.keys.has(key)) break;
      first = run.ranAt;
    }
    return Math.max(0, nowMs - Date.parse(first)) / DAY_MS;
  });
  return Math.round((ages.reduce((a, b) => a + b, 0) / ages.length) * 10) / 10;
}

/**
 * One review type's trend from its runs, newest first (security runs already carrying decisions
 * from the same repo's previous run, as the page shows them): null with fewer than two runs, since
 * a trend starts after the second.
 */
export function reviewTrend(
  newestFirst: readonly SystemReviewRun[],
  nowMs: number,
  weeks = SYSTEM_REVIEW_TREND_WEEKS,
): SystemReviewTrend | null {
  if (newestFirst.length < 2) return null;
  const timed = newestFirst.map((r, i) => ({
    r,
    ms: Date.parse(r.ranAt),
    previous: newestFirst[i + 1] ?? null,
  }));

  const thisWeek = Date.parse(`${weekOf(new Date(nowMs))}T00:00:00.000Z`);
  const openTotalBy = (endMs: number): SeverityCounts | null => {
    const run = timed.find((t) => t.ms < endMs)?.r;
    return run ? openAt(run, Math.min(endMs, nowMs)) : null;
  };

  const out: SystemReviewTrendWeek[] = [];
  for (let k = weeks - 1; k >= 0; k--) {
    const start = thisWeek - k * WEEK_MS;
    const end = start + WEEK_MS;
    const inWeek = timed.filter((t) => t.ms >= start && t.ms < end);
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
      verdict: inWeek[0]?.r.verdict ?? null,
    });
  }
  return { weeks: out, meanOpenAgeDays: meanOpenAge(newestFirst, nowMs) };
}
