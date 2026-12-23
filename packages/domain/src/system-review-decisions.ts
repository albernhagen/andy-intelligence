import type { SystemReviewRun } from "@andy/contracts";

/**
 * Carries Andy's decisions from the previous run of the same source repo onto a new security run
 * (the same risk id keeps its ticket or dismissal), or from a replayed weekly result onto its
 * rebuilt run (AI-1068). Claims still in flight aren't carried. Pure.
 */
export function carryDecisions(
  run: SystemReviewRun,
  previous: SystemReviewRun | null,
): SystemReviewRun {
  if (!previous) return run;
  const decided = new Map(
    previous.findings
      .filter((f) => f.status === "dismissed" || (f.status === "ticketed" && f.ticketKey))
      .map((f) => [f.id, f]),
  );
  if (decided.size === 0) return run;
  return {
    ...run,
    findings: run.findings.map((f) => {
      const d = f.status === "open" ? decided.get(f.id) : undefined;
      return d
        ? {
            ...f,
            status: d.status,
            ticketKey: d.ticketKey,
            reason: d.reason,
            decidedAt: d.decidedAt,
          }
        : f;
    }),
  };
}
