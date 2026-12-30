// Writing a system flag (ADR-0189, AI-1398): the stored reason and the timeline note, for every
// kind of cause.
import {
  NEEDS_YOU_NOTE_MAX,
  type NeedsYouCause,
  type SystemNeedsYouReason,
  type WorkTracker,
} from "@andy/contracts";
import { CAUSE_ADVICE } from "../needs-you-advice";
import type { FlagWhy, StartRefusalInfo } from "./types";

/** A system flag's stored reason (ADR-0189): the note without a leading "Needs you: ", cut. */
export function systemReasonOf(
  cause: NeedsYouCause,
  note: string,
  at: Date,
  run?: FlagWhy["run"],
  refusal?: StartRefusalInfo,
): SystemNeedsYouReason {
  const text = note.replace(/^Needs you:\s*/i, "").trim() || CAUSE_ADVICE[cause].headline;
  return {
    kind: "system",
    cause,
    note: text.length > NEEDS_YOU_NOTE_MAX ? `${text.slice(0, NEEDS_YOU_NOTE_MAX - 1)}…` : text,
    at: at.toISOString(),
    ...(run ? { run: { id: run.id, step: run.step } } : {}),
    ...(refusal?.start
      ? { start: { refusedBy: refusal.start.refusedBy, step: refusal.start.step } }
      : {}),
    ...(refusal?.code ? { startCode: refusal.code } : {}),
  };
}

/**
 * Flags a ticket Needs-you for a system cause (ADR-0189): the note goes on the timeline and is
 * stored beside the flag, so the ticket page, the inbox and MCP say why without the timeline.
 */
export async function flagForAndy(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  cause: NeedsYouCause,
  note: string,
  at: Date = new Date(),
): Promise<void> {
  await writeFlag(tracker, ticket, note, systemReasonOf(cause, note, at));
}

/**
 * Flags a ticket `start_failed` (AI-868) with what refused the start; `start` left out when it
 * is none of the five refusals. `startRecorded` marks it written since then, so a flag without
 * `start` isn't read as an older one.
 */
export async function flagStartFailed(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  note: string,
  at: Date,
  refusal?: StartRefusalInfo,
): Promise<void> {
  await writeFlag(tracker, ticket, note, {
    ...systemReasonOf("start_failed", note, at, undefined, refusal),
    startRecorded: true,
  });
}

async function writeFlag(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  note: string,
  reason: SystemNeedsYouReason,
): Promise<void> {
  await tracker.addComment(ticket.projectId, ticket.id, note, "system");
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    { fields: { needsAttention: true, needsYouReason: reason } },
    "system",
  );
}
