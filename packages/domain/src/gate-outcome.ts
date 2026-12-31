import type { RunMetrics, RunOutcome } from "@andy/contracts";
import type { GateDecision } from "./gate";

/** How a build's PR went, for its run's record (split from gate-service.ts). */

/** Failures seen so far stay seen: a later green rerun doesn't erase them. */
export function progress(
  prior: RunMetrics | null,
  decision: GateDecision,
  sha: string,
): RunMetrics {
  const seen = emptyOr(prior);
  return {
    ...seen,
    ciGreenFirstTry: seen.ciGreenFirstTry === false || decision.ciFailed ? false : null,
    reviewFailures: [
      ...new Set([...seen.reviewFailures, ...decision.failedReviews.map((n) => `${n}@${sha}`)]),
    ].slice(0, 50),
  };
}

export function emptyOr(metrics: RunMetrics | null): RunMetrics {
  return (
    metrics ?? {
      ciGreenFirstTry: null,
      reviewFailures: [],
      reviewBlockers: null,
      andyCommits: null,
      reworks: null,
      costEstimateUsd: null,
    }
  );
}

export function gateOutcome(merged: boolean, metrics: RunMetrics): RunOutcome {
  if (!merged) return "failed";
  return (metrics.andyCommits ?? 0) === 0 && metrics.reviewBlockers === 0
    ? "merged_clean"
    : "reworked";
}
