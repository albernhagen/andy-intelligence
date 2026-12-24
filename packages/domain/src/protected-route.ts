import type { Ticket, TicketFields } from "@andy/contracts";
import { globToRegExp, protectedFiles } from "./gate";
import { KEPT_PATHS } from "./merge-paths";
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

const KEPT = KEPT_PATHS.map(globToRegExp);

/**
 * The entries of `touches` on a kept path (`KEPT_PATHS`, ADR-0124), each once, in order. A build
 * can't edit them, so a ticket that needs one ships an unfinished PR (AI-1035).
 */
export function keptTouches(touches: readonly string[]): string[] {
  return [...new Set(touches)].filter((p) => KEPT.some((re) => re.test(p)));
}

/** How many kept paths a note names before it counts the rest. */
const NOTE_PATHS_MAX = 5;

/**
 * The Needs-you note for a ticket whose touches include kept paths: what next, then which ones
 * (last, so a cut at the note's cap drops paths, not the next step).
 */
export function keptPathsNote(kept: readonly string[]): string {
  const shown = kept.slice(0, NOTE_PATHS_MAX).join(", ");
  const more = kept.length > NOTE_PATHS_MAX ? ` and ${kept.length - NOTE_PATHS_MAX} more` : "";
  return `It changes owner-merge files a build can't edit. Do it in a session, or split that part into its own ticket; pick the agent as the worker to build the rest anyway. Owner-merge files: ${shown}${more}.`;
}

/** The start of a kept-paths note; the note may be cut at its cap, so match the start only. */
const KEPT_NOTE_START = keptPathsNote([]).split(" Owner-merge files:")[0] ?? "";

/**
 * Whether a ticket's flag is the session route's own (AI-1192): a system `todo` with the
 * protected-only or kept-paths note. Any other flag is not.
 */
export function isSessionRouteFlag(ticket: Pick<Ticket, "needsAttention" | "needsYouReason">) {
  const r = ticket.needsYouReason;
  if (!ticket.needsAttention || r?.kind !== "system" || r.cause !== "todo") return false;
  return r.note.startsWith(PROTECTED_ONLY_NOTE) || r.note.startsWith(KEPT_NOTE_START);
}

/**
 * AI-832, AI-1035: a ready change only on protected paths, or on any kept path, can't be built
 * whole, so a session does it: worker `me` and a Needs-you flag saying why. Andy's own pick, on the
 * ticket or its epic, and an epic (it never builds) are left alone; so is a ticket that isn't
 * ready, whose own flag stands.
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
  const touches = fills.touches ?? ticket.touches;
  const kept = keptTouches(touches);
  const note = touchesOnlyProtected(touches)
    ? PROTECTED_ONLY_NOTE
    : kept.length > 0
      ? keptPathsNote(kept)
      : null;
  if (!note) return null;
  return {
    fields: { overrides: { ...ticket.overrides, assignee: "me" as const } },
    flag: {
      needsAttention: true as const,
      needsYouReason: systemReasonOf("todo", note, at),
    },
    note,
  };
}
