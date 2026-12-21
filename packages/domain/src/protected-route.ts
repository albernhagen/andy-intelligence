import type { Ticket, TicketFields } from "@andy/contracts";
import { protectedFiles } from "./gate";
import { systemReasonOf } from "./needs-you-reason";
import { withEpicOverrides } from "./overrides";

/** Why a ticket goes to a session instead of a build (AI-832). */
export const PROTECTED_ONLY_NOTE =
  "Every file it changes is on a protected path (workflows, infra, scripts, agent rules) that a build can't edit: a session must do it.";

/**
 * Whether every path in `touches` is on the strict protected list (the one Autopilot also holds):
 * an agent build can't change any of them, so building the ticket wastes the run (AI-832). False
 * for no touches; one ordinary path makes a build worth trying.
 */
export function touchesOnlyProtected(touches: readonly string[]): boolean {
  const files = [...new Set(touches)].map((path) => ({ path, previousPath: null }));
  return files.length > 0 && protectedFiles(files, [], true).length === files.length;
}

/**
 * AI-832: a ready change only on protected paths can't be built, so a session does it: worker
 * `me` and a Needs-you flag saying why. Andy's own pick, on the ticket or its epic, and an epic
 * (it never builds) are left alone; so is a ticket that isn't ready, whose own flag stands.
 */
export function sessionRoute(
  ticket: Ticket,
  fills: TicketFields,
  epic: Ticket | null,
  readyNow: boolean,
  at: Date,
) {
  const picked = withEpicOverrides(ticket, epic).overrides.assignee;
  if (!readyNow || ticket.type === "epic" || picked) return null;
  if (!touchesOnlyProtected(fills.touches ?? ticket.touches)) return null;
  return {
    fields: { overrides: { ...ticket.overrides, assignee: "me" as const } },
    flag: {
      needsAttention: true as const,
      needsYouReason: systemReasonOf("todo", PROTECTED_ONLY_NOTE, at),
    },
  };
}
