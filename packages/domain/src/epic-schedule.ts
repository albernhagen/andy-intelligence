import type { Project, Run, Ticket } from "@andy/contracts";

/**
 * The epic part of build scheduling (AI-848). Pure: `BuildDispatcher` reads the tickets and runs
 * once per pass and asks these. A Ready ticket of an epic starts only while its blockers are Done
 * (merged), its touches are free of leases and builds in flight, and the epic has fewer builds in
 * flight than its limit; the project dial and the global cap are `mayDispatch`'s.
 */

/**
 * Why a Ready ticket didn't start on a pass, logged with the ticket (AI-848). `blocker`: a
 * `blockedBy` ticket isn't Done. `blocker_cycle`: it is in a `blockedBy` cycle. `epic_cap`: its
 * epic has its runs at once in flight. `touches_overlap`, `file_lease_cap`: ADR-0080, ADR-0307.
 * `not_ready`: the Definition of Ready isn't met. `build_cap`: its automatic builds are used up.
 * `cap`: quota use is at 90% of its cap, so nothing new starts (AI-849).
 */
export type BuildWait =
  | "blocker"
  | "blocker_cycle"
  | "epic_cap"
  | "touches_overlap"
  | "file_lease_cap"
  | "not_ready"
  | "build_cap"
  | "cap";

/** Builds of one epic in flight at once: the lower of the epic limit and the project's dial. */
export function epicLimit(project: Pick<Project, "epicRunsAtOnce" | "runsAtOnce">): number {
  return Math.min(project.epicRunsAtOnce, project.runsAtOnce);
}

/**
 * Builds in flight per epic id, from the build runs in flight and the tickets they belong to.
 * A run whose ticket isn't among `tickets`, or has no epic, counts for none.
 */
export function epicBuildsInFlight(
  inFlight: readonly Pick<Run, "ticketId">[],
  tickets: readonly Pick<Ticket, "id" | "parentId">[],
): Map<string, number> {
  const parentOf = new Map(tickets.map((t) => [t.id, t.parentId]));
  const counts = new Map<string, number>();
  for (const run of inFlight) {
    const epic = run.ticketId ? parentOf.get(run.ticketId) : null;
    if (epic) counts.set(epic, (counts.get(epic) ?? 0) + 1);
  }
  return counts;
}

/**
 * The ids of the tickets that sit on a `blockedBy` cycle among `tickets` (refs by key or id). Pass
 * only tickets that aren't Done: a Done blocker is merged and blocks nothing. A ticket that only
 * waits behind a cycle isn't on it.
 */
export function blockerCycleMembers(
  tickets: readonly Pick<Ticket, "id" | "key" | "blockedBy">[],
): Set<string> {
  const byRef = new Map<string, string>();
  for (const t of tickets) {
    byRef.set(t.id, t.id);
    byRef.set(t.key, t.id);
  }
  const edges = new Map(
    tickets.map((t) => [t.id, [...new Set(t.blockedBy.flatMap((ref) => byRef.get(ref) ?? []))]]),
  );
  const members = new Set<string>();
  // A ticket is on a cycle when it can reach itself through its blockers.
  for (const t of tickets) {
    const seen = new Set<string>();
    const stack = [...(edges.get(t.id) ?? [])];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      if (next === t.id) {
        members.add(t.id);
        break;
      }
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(edges.get(next) ?? []));
    }
  }
  return members;
}
