import type { Ticket, WorkTracker } from "@andy/contracts";
import { FRESH_BUILD_SPENT, freshBuildUsed } from "./fresh-build-marks";
import { flagForAndy } from "./needs-you-reason";

function log(severity: "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "ci-fix-runs", ...fields }));
}

/**
 * Flags a ticket `fix_cap` (AI-866) with the note `words` gives, lower case first. `words` gets whether the ticket already had its one fresh
 * build: a second time the note starts with `FRESH_BUILD_SPENT`, so the item stays with Andy and
 * says why. A first time tells `onFlagged` (Autopilot), which never makes it throw.
 */
export async function flagFixCap(
  tracker: Pick<WorkTracker, "listEvents" | "addComment" | "updateTicket">,
  ticket: Ticket,
  words: (spent: boolean) => string,
  onFlagged: ((projectId: string, ticketId: string) => Promise<unknown>) | null,
): Promise<void> {
  const spent = await tracker
    .listEvents(ticket.projectId, ticket.id)
    .then(freshBuildUsed, (err) => {
      log("WARNING", "fresh build history unread", { ticket: ticket.key, error: String(err) });
      return false;
    });
  const text = words(spent);
  const note = spent ? `${FRESH_BUILD_SPENT} ${text[0]?.toUpperCase()}${text.slice(1)}` : text;
  await flagForAndy(tracker, ticket, "fix_cap", `Needs you: ${note}`);
  if (spent || !onFlagged) return;
  await onFlagged(ticket.projectId, ticket.id).catch((err: unknown) =>
    log("ERROR", "fix cap listener failed", { ticket: ticket.key, error: String(err) }),
  );
}
