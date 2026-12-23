import { IMPROVE_RUN_LIMITS, type ImproveInputKind } from "@andy/contracts";

/** A problem one input shows: its source, its key in that source, and how often it came up. */
export interface ImproveCandidate {
  source: ImproveInputKind;
  key: string;
  /** Times it came up in the window: tasks, PRs or findings. */
  count: number;
}

/**
 * Ties on count go to the source that most directly costs a failed task first: failures, then
 * blockers, then repeated review findings, then weekly review findings.
 */
const SOURCE_ORDER: Record<ImproveInputKind, number> = {
  failure_causes: 0,
  blockers: 1,
  review_finding_kinds: 2,
  weekly_review_findings: 3,
};

/**
 * The problems an Improve run works on (AI-1116, ADR-0513): candidates from the run's inputs,
 * ranked, at most `IMPROVE_RUN_LIMITS.problems`. The same source and key listed twice count as
 * one candidate with their counts added; a candidate seen 0 times is no problem. Order: count,
 * highest first; then the source (`SOURCE_ORDER`); then the key in code-unit order, so the same
 * input always gives the same answer whatever order it arrives in.
 */
export function rankImproveProblems(
  candidates: readonly ImproveCandidate[],
  max: number = IMPROVE_RUN_LIMITS.problems,
): ImproveCandidate[] {
  const merged = new Map<string, ImproveCandidate>();
  for (const c of candidates) {
    if (!(c.count > 0)) continue;
    const id = `${c.source}\u0000${c.key}`;
    const seen = merged.get(id);
    merged.set(id, { source: c.source, key: c.key, count: (seen?.count ?? 0) + c.count });
  }
  return [...merged.values()]
    .sort(
      (a, b) =>
        b.count - a.count ||
        SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    .slice(0, Math.max(0, Math.min(max, IMPROVE_RUN_LIMITS.problems)));
}
