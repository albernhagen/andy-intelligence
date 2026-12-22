import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * A stall (AI-987): an open ticket, or its open PR, that nothing is moving. No agent task runs or
 * is queued for it, no dated wait resumes it on its own, and it isn't waiting only for Andy's
 * merge, yet it has been idle past the stall threshold. Report-only: nothing restarts it.
 */

/** Ready tickets one stall lists as blocked behind it (ADR-0028); the rest are left out. */
export const STALL_BLOCKED_MAX = 50;

export const Stall = z.object({
  projectId: Id,
  /** The stalled ticket; one record per ticket, so the ticket's id is the record's id. */
  ticketId: Id,
  ticketKey: z.string().min(1).max(100),
  stage: Stage,
  /** Its open PR's number when the ticket has one; null otherwise. */
  prNumber: z.number().int().positive().nullable(),
  /** Its last activity found: the ticket's last change or its newest agent task. */
  idleSince: Timestamp,
  /** When a stall check first found it stalled (this time round). */
  firstSeenAt: Timestamp,
  /** When a stall check last found it stalled. */
  lastSeenAt: Timestamp,
  /** Keys of Ready tickets blocked behind it, counted under it instead of on their own. */
  blocked: z.array(z.string().min(1).max(100)).max(STALL_BLOCKED_MAX),
  /** False once a later check found it moving again, closed or merged. */
  open: z.boolean(),
  closedAt: Timestamp.nullable(),
});
export type Stall = z.infer<typeof Stall>;

/** What one stall check found for a ticket; the store adds the times and the open state. */
export type FoundStall = Pick<
  Stall,
  "ticketId" | "ticketKey" | "stage" | "prNumber" | "idleSince" | "blocked"
>;

/**
 * The records one check writes, from the open stalls before it (shared by every `StallStore`):
 * each found stall open (a known one keeps its first-seen time), and each other open stall
 * closed at `now`, unless its ticket is in `unjudged` (a read cap stopped the check first).
 */
export function recordedStalls(
  projectId: string,
  open: readonly Stall[],
  found: readonly FoundStall[],
  unjudged: readonly string[],
  now: string,
): Stall[] {
  const before = new Map(open.map((s) => [s.ticketId, s]));
  const stalled = new Set(found.map((f) => f.ticketId));
  const kept = new Set(unjudged);
  const closed = open
    .filter((s) => !stalled.has(s.ticketId) && !kept.has(s.ticketId))
    .map((s): Stall => ({ ...s, open: false, closedAt: now }));
  const current = found.map((f): Stall => ({
    projectId,
    ticketId: f.ticketId,
    ticketKey: f.ticketKey,
    stage: f.stage,
    prNumber: f.prNumber,
    idleSince: f.idleSince,
    blocked: f.blocked.slice(0, STALL_BLOCKED_MAX),
    firstSeenAt: before.get(f.ticketId)?.firstSeenAt ?? now,
    lastSeenAt: now,
    open: true,
    closedAt: null,
  }));
  return [...closed, ...current];
}
