import type { TicketEvent } from "@andy/contracts";

/**
 * What a ticket's timeline says about its verification (AI-188, AI-458): the system comments the
 * verification run writes, and the counts and findings read back from them.
 */

/** Ticket comments that mark a queued fix build; counted for the fix cap. */
export const FIX_QUEUED_PREFIX = "Fix task queued";

/** How every verdict comment starts (`verdictComment`). */
export const VERDICT_PREFIX = "Verify task: **";

/** Ticket comments that mark a verify task start; counted for the per-ticket cap. */
export const VERIFY_STARTED_PREFIX = "Verify task started";

/** Verify task starts on the ticket since it last entered Verifying (its own comments). */
export function verifyStartsSinceEntry(events: TicketEvent[]): number {
  const entry = events.findLastIndex(
    (e) => e.kind === "stage_changed" && e.data.to === "verifying",
  );
  return events
    .slice(entry + 1)
    .filter(
      (e) =>
        e.kind === "comment" &&
        e.actor === "system" &&
        (e.body ?? "").startsWith(VERIFY_STARTED_PREFIX),
    ).length;
}

const isSystemComment = (e: TicketEvent, prefix: string) =>
  e.kind === "comment" && e.actor === "system" && (e.body ?? "").startsWith(prefix);

/**
 * Fix builds queued for the ticket (AI-458) since someone other than the system last moved it to
 * Ready: a move by Andy or a session starts a new count.
 */
export function fixTasksQueued(events: TicketEvent[]): number {
  const reset = events.findLastIndex(
    (e) => e.kind === "stage_changed" && e.data.to === "ready" && e.actor !== "system",
  );
  return events.slice(reset + 1).filter((e) => isSystemComment(e, FIX_QUEUED_PREFIX)).length;
}

/**
 * What the next build of the ticket should fix (AI-458): the evidence comment of the latest
 * verdict since the ticket last entered Verifying, when that verdict failed it. Null when it was
 * never verified or the latest verdict passed. Model-written text: the build prompt carries it
 * as untrusted data.
 */
export function verifyFindings(events: TicketEvent[]): string | null {
  const entry = events.findLastIndex(
    (e) => e.kind === "stage_changed" && e.data.to === "verifying",
  );
  if (entry < 0) return null;
  const last = events.slice(entry + 1).findLast((e) => isSystemComment(e, VERDICT_PREFIX));
  const body = last?.body ?? "";
  return body.startsWith(`${VERDICT_PREFIX}fail**`) ? body : null;
}
