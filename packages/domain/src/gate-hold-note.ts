import type { Ticket } from "@andy/contracts";
import type { GateDecision } from "./gate";
import { ACCESS_UNKNOWN } from "./gate-access";
import { mergeHoldFor } from "./merge-hold-flags";

const MAX_LISTED_FILES = 20;

/** The Needs-you note of a green PR only Andy merges: why, and which files. */
export function holdNote(decision: GateDecision, number: number): string {
  // A spike's protected path is also outside docs/: list it once.
  const files = [...new Set([...decision.protectedFiles, ...decision.outsideDocs])]
    .slice(0, MAX_LISTED_FILES)
    .join(", ");
  const why = decision.manifestNotes.map((n) => ` ${n}.`).join("");
  return `PR #${number} is green and only you merge it (${decision.reasons.join(", ")})${files ? `: ${files}` : ""}.${why} Review it, then merge it yourself or send it back.`;
}

/**
 * AI-1506: the ticket's note still says the security review hasn't answered about access, and now it
 * has. A review started from the default branch can finish after the PR is flagged, and its sentence
 * is what Andy needs.
 */
export function awaitsAccessAnswer(ticket: Ticket, number: number, note: string): boolean {
  const unanswered = ACCESS_UNKNOWN.note ?? "";
  const reason = ticket.needsYouReason;
  if (reason?.kind !== "system" || !mergeHoldFor(ticket, number)) return false;
  return reason.note.includes(unanswered) && !note.includes(unanswered);
}
