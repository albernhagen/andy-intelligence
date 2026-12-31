import type { Ticket, WorkTracker } from "@andy/contracts";
import { behindLeaseWords, leasedPaths, type FileLeases } from "./file-leases";
import { FRESH_BUILD_SPENT, freshBuildUsed } from "./fresh-build-marks";
import { flagForAndy } from "./needs-you-reason";

function log(severity: "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "ci-fix-runs", ...fields }));
}

/** Starts the system comment left when a spent `fix_cap` flag releases the ticket's file lease. */
export const LEASE_RELEASED_PREFIX = "**File lease released**";

/** Who hears of a `fix_cap` flag (the fix runs' fields, set after construction). */
export interface CapListeners {
  /** Autopilot, told of a first flag; null: nobody listens. */
  onCapFlagged: ((projectId: string, ticketId: string) => Promise<unknown>) | null;
  /** The file leases a spent flag releases; null: leases are left to expire. */
  leases: Pick<FileLeases, "drop" | "held"> | null;
}

/**
 * Flags a ticket `fix_cap` (AI-866) with the note `words` gives, lower case first. `words` gets the
 * sentence naming the Ready tickets its file lease holds back (AI-1391; "" when none) and whether
 * the ticket already had its one fresh build: a second time the note starts with `FRESH_BUILD_SPENT`, so the item stays with Andy and
 * says why. A first time tells `onCapFlagged` (Autopilot), which never makes it throw. A second
 * time releases the ticket's file lease (AI-1063): nothing more is tried on the PR, so it shouldn't
 * hold other Ready tickets back. A failed release is logged; the lease then expires on its own.
 */
export async function flagFixCap(
  tracker: Pick<WorkTracker, "listEvents" | "listTickets" | "addComment" | "updateTicket">,
  ticket: Ticket,
  words: (spent: boolean, behind: string) => string,
  { onCapFlagged, leases }: CapListeners,
): Promise<void> {
  const spent = await tracker
    .listEvents(ticket.projectId, ticket.id)
    .then(freshBuildUsed, (err) => {
      log("WARNING", "fresh build history unread", { ticket: ticket.key, error: String(err) });
      return false;
    });
  const behind = leases ? await behindLeaseWords(tracker, leases, ticket, spent) : "";
  const text = words(spent, behind);
  const note = spent ? `${FRESH_BUILD_SPENT} ${text[0]?.toUpperCase()}${text.slice(1)}` : text;
  await flagForAndy(tracker, ticket, "fix_cap", `Needs you: ${note}`);
  if (spent) {
    if (leases) await releaseSpentLease(tracker, ticket, leases);
    return;
  }
  if (!onCapFlagged) return;
  await onCapFlagged(ticket.projectId, ticket.id).catch((err: unknown) =>
    log("ERROR", "fix cap listener failed", { ticket: ticket.key, error: String(err) }),
  );
}

/** Drops a spent ticket's file lease and says so on its ticket; never throws (a failure is logged). */
async function releaseSpentLease(
  tracker: Pick<WorkTracker, "addComment">,
  ticket: Ticket,
  leases: Pick<FileLeases, "drop">,
): Promise<void> {
  try {
    const lease = await leases.drop(ticket.projectId, ticket.id);
    if (!lease) return;
    await tracker.addComment(
      ticket.projectId,
      ticket.id,
      `${LEASE_RELEASED_PREFIX} on ${leasedPaths(lease.paths)}: this ticket's fix tasks and its one fresh build are spent, so its PR no longer holds other Ready tickets back. The PR stays open.`,
      "system",
    );
  } catch (err) {
    log("WARNING", "file lease release after fix cap failed", {
      ticket: ticket.key,
      error: String(err),
    });
  }
}
