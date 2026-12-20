import type { FileLease, MergeQueueState, Ticket } from "@andy/contracts";
import { blockingLease } from "./file-leases";
import type { EpicChild } from "./epic-rollup";

/**
 * What each ticket of an epic waits on, for the `status` tool (AI-860). Pure: the caller reads the
 * leases, the builds in flight and the merge queues once and passes them in.
 */

/**
 * `blocker`: a `blockedBy` ticket isn't Done. `lease`: another ticket holds a file lease that
 * overlaps its `touches`. `cap`: its epic already has its builds at once in flight.
 */
export type EpicWaitReason = "blocker" | "lease" | "cap";

export interface EpicTicketWait {
  reason: EpicWaitReason;
  /** The ticket that blocks it, holds the lease, or (cap) is building; null when not named. */
  by: string | null;
}

/** Where a ticket's PR stands in its repo's merge queue; 1 merges first. */
export interface QueuePosition {
  position: number;
  of: number;
}

export interface EpicWaitFacts {
  leases: readonly FileLease[];
  /** Keys of the epic's tickets with a build in flight. */
  building: readonly string[];
  /** Builds of the epic at once: `epicLimit`. */
  limit: number;
}

/**
 * Why a Ready ticket doesn't start, in the dispatcher's order (blocker, epic cap, lease); null for
 * a ticket in another stage, or one nothing holds back.
 */
export function epicTicketWait(
  ticket: Pick<Ticket, "id" | "stage" | "touches">,
  child: Pick<EpicChild, "openBlockers">,
  facts: EpicWaitFacts,
): EpicTicketWait | null {
  if (ticket.stage !== "ready") return null;
  const [blocker] = child.openBlockers;
  if (blocker) return { reason: "blocker", by: blocker };
  if (facts.building.length >= facts.limit) return { reason: "cap", by: facts.building[0] ?? null };
  const lease = blockingLease(ticket, facts.leases);
  return lease ? { reason: "lease", by: lease.ticketKey } : null;
}

/**
 * Each queued ticket's place in the merge queues of the project's repos, by ticket key: its index
 * among the project's own entries (already in merge order) and their count. Other projects'
 * entries are neither counted nor named, so the numbers leak nothing about them.
 */
export function queuePositions(
  projectId: string,
  queues: readonly MergeQueueState[],
): Map<string, QueuePosition> {
  const out = new Map<string, QueuePosition>();
  for (const q of queues) {
    const own = q.entries.filter((e) => e.projectId === projectId);
    own.forEach((e, i) => {
      if (e.ticketKey) out.set(e.ticketKey, { position: i + 1, of: own.length });
    });
  }
  return out;
}
