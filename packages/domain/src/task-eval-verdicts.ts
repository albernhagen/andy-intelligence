import type { TaskEvalCaseResult, TaskEvalRun, TaskEvalVerdict } from "@andy/contracts";
import { anyCasePassed, casesThatRan } from "./task-eval-checks";

// Split from task-evals.ts (AI-1136: max-lines): a run's baseline key, its main baseline and its
// verdict against it.

/** AI-701: how far a run may fall from its baseline before it fails (the spike's thresholds). */
const TASK_EVAL_THRESHOLDS = {
  /** Pass rate, in percentage points, below the baseline's. */
  passRateDropPoints: 10,
  /** Cost per completed (passed) case, in percent above the baseline's. */
  costRisePercent: 25,
} as const;

/** The baseline key (AI-701): each case with the model and effort it ran on, by case id. */
export function routeKeyOf(cases: readonly TaskEvalCaseResult[]): string {
  return [...cases]
    .sort((a, b) => a.caseId.localeCompare(b.caseId))
    .map((c) => `${c.caseId}=${c.model ?? "-"}/${c.effort ?? "-"}`)
    .join(",")
    .slice(0, 2000);
}

/**
 * AI-882: when a run counts as main's: a main run (no PR, no branch) from when it ended, or a PR
 * run from when its PR merged at the run's commit and its run passed (AI-1142: or had no baseline
 * to compare with). Null: not a main run (a
 * branch run, AI-883, never is). Runs from
 * before AI-882 have no PR, so they count: the executor only ever ran main's harness.
 */
function onMainSince(r: TaskEvalRun): string | null {
  // AI-1193: a comparison ran chosen configurations, not main's routes.
  if (r.configurations.length > 0) return null;
  // AI-883: a branch run ran a branch's procedures, never main's.
  if (r.branch && r.pullRequest === null) return null;
  // AI-1163: a weekly run sets the score PR runs compare with once at least one case passed.
  if (r.weekly && !anyCasePassed(r)) return null;
  if (r.pullRequest === null) return r.endedAt ?? r.createdAt;
  // AI-884: a PR run that read none of its PR's changes measured main's harness, not the merge.
  if (!r.testsChange) return null;
  // AI-1142 (ADR-0476): a run with no baseline is the first measurement of the harness that
  // merged, so it seeds main's baseline, once at least one case passed.
  const state = r.verdict?.state;
  const seeds = state === "no_baseline" && anyCasePassed(r);
  return state === "passed" || seeds ? r.mergedAt : null;
}

/**
 * AI-1163: main's newest finished run on any routes, by when it became main's: the commit a
 * weekly run compares main's tip with to tell whether anything changed. Null: none.
 */
export function lastMainRunOf(recent: readonly TaskEvalRun[]): TaskEvalRun | null {
  let best: { run: TaskEvalRun; since: string } | null = null;
  for (const r of recent) {
    if (r.status !== "finished") continue;
    const since = onMainSince(r);
    if (since !== null && (!best || since > best.since)) best = { run: r, since };
  }
  return best?.run ?? null;
}

/**
 * AI-882: the baseline for a finished run, main or PR alike: the newest finished main run on the
 * same routes (`routeKey`), newest by when it became main's. AI-1136: or on more cases, each of
 * this run's on the same route (a PR run takes only the cases its change reads); the verdict
 * then compares the same cases. Null: no such run (`no_baseline`).
 */
export function mainBaselineOf(
  runId: string,
  routeKey: string,
  recent: readonly TaskEvalRun[],
): TaskEvalRun | null {
  const wanted = routeKey.split(",");
  const covers = (key: string | null) => {
    if (key === null) return false;
    const has = new Set(key.split(","));
    return wanted.every((part) => has.has(part));
  };
  let best: { run: TaskEvalRun; since: string } | null = null;
  for (const r of recent) {
    if (r.id === runId || r.status !== "finished" || !covers(r.routeKey)) continue;
    const since = onMainSince(r);
    if (since !== null && (!best || since > best.since)) best = { run: r, since };
  }
  return best?.run ?? null;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** A set of cases' pass rate and cost per completed (passed) case (AI-701). */
function scoreOf(all: readonly TaskEvalCaseResult[]) {
  const cases = casesThatRan(all);
  const passed = cases.filter((c) => c.state === "passed").length;
  const passRate = cases.length > 0 ? round((passed / cases.length) * 100, 1) : 0;
  const cost = cases.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
  return { passRate, costPerCompletedUsd: passed > 0 ? round(cost / passed, 4) : null };
}

/**
 * A finished run against its baseline (AI-701): it fails when its pass rate is more than 10
 * points below the baseline's, or its cost per completed case more than 25% above it.
 */
export function verdictOf(
  cases: readonly TaskEvalCaseResult[],
  baseline: TaskEvalRun | null,
): TaskEvalVerdict {
  const { passRate, costPerCompletedUsd } = scoreOf(cases);
  // AI-1136: a baseline on more cases is scored on this run's cases alone.
  const ids = new Set(cases.map((c) => c.caseId));
  const all = baseline?.cases ?? [];
  const same = all.filter((c) => ids.has(c.caseId));
  const base = !baseline?.verdict
    ? null
    : same.length === all.length
      ? baseline.verdict
      : same.length > 0
        ? scoreOf(same)
        : null;
  if (!baseline || !base) {
    return {
      state: "no_baseline",
      passRate,
      costPerCompletedUsd,
      baselineRunId: null,
      baselinePassRate: null,
      baselineCostPerCompletedUsd: null,
      reasons: [],
    };
  }
  const reasons: string[] = [];
  const drop = base.passRate - passRate;
  if (drop > TASK_EVAL_THRESHOLDS.passRateDropPoints) {
    reasons.push(
      `Pass rate fell ${round(drop, 1)} points, from ${base.passRate}% to ${passRate}%.`,
    );
  }
  const before = base.costPerCompletedUsd;
  if (before !== null && before > 0 && costPerCompletedUsd !== null) {
    const rise = ((costPerCompletedUsd - before) / before) * 100;
    if (rise > TASK_EVAL_THRESHOLDS.costRisePercent) {
      reasons.push(
        `Cost per completed case rose ${round(rise, 0)}%, from $${before} to $${costPerCompletedUsd}.`,
      );
    }
  }
  return {
    state: reasons.length > 0 ? "failed" : "passed",
    passRate,
    costPerCompletedUsd,
    baselineRunId: baseline.id,
    baselinePassRate: base.passRate,
    baselineCostPerCompletedUsd: before,
    reasons,
  };
}
