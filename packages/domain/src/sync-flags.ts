import type { NeedsYouCause, PullRequest, Ticket, WorkTracker } from "@andy/contracts";
import { questionsReason } from "./needs-you-reason";

/**
 * AI-786: the Needs-you flags an update from main leaves on a ticket (`sync_stopped`, `sync_cap`)
 * say its PR conflicts with main. They are true when set and stale once the PR stops conflicting
 * (a thread merged main by hand, or someone pushed a fix), so the web UI must drop them then, not
 * wait for the next stop to replace them.
 */

/** Causes that say "its PR conflicts with main". */
export const SYNC_FLAG_CAUSES: readonly NeedsYouCause[] = ["sync_stopped", "sync_cap"];

const PR_IN_NOTE = /\bPR #(\d+)\b/;

/**
 * Whether the ticket's Needs-you flag is an update-from-main flag about PR `number`. Each note
 * names its PR as "PR #<n>"; an older note naming none is about the ticket's own PR.
 */
export function syncFlagFor(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason">,
  number: number,
): boolean {
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || reason?.kind !== "system") return false;
  if (!SYNC_FLAG_CAUSES.includes(reason.cause)) return false;
  const named = PR_IN_NOTE.exec(reason.note)?.[1];
  return named === undefined || named === String(number);
}

/**
 * Whether GitHub says the open PR no longer conflicts with its base: `conflicts` false, or not
 * computed and its head already contains the base. Unknown both ways is not clean.
 */
export function noLongerConflicts(
  pr: Pick<PullRequest, "state" | "conflicts">,
  headContainsBase: boolean | null,
): boolean {
  if (pr.state !== "open") return false;
  if (pr.conflicts === false) return true;
  return pr.conflicts == null && headContainsBase === true;
}

/**
 * Clears the ticket's update-from-main flag about PR `number` (AI-786), with a timeline comment
 * saying why. Open questions stay as the reason. Returns false when there was nothing to clear,
 * or the ticket changed meanwhile (the next check clears it).
 */
export async function clearSyncFlag(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment" | "listQuestions">,
  ticket: Ticket,
  number: number,
  now: Date,
  /** AI-866: only a `sync_cap` flag, cleared because the update from main started again. */
  capReset = false,
): Promise<boolean> {
  if (!syncFlagFor(ticket, number)) return false;
  const reason = ticket.needsYouReason;
  if (capReset && (reason?.kind !== "system" || reason.cause !== "sync_cap")) return false;
  await dropFlag(
    tracker,
    ticket,
    now,
    capReset
      ? `The 24-hour cap on updates from main reset, so the update from main for PR #${number} started again and its flag is cleared.`
      : `PR #${number} no longer conflicts with main, so its "update from main stopped" flag is cleared.`,
  );
  return true;
}

/** Drops the ticket's Needs-you flag and says why; open questions stay as the reason. */
export async function dropFlag(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment" | "listQuestions">,
  ticket: Ticket,
  now: Date,
  said: string,
): Promise<void> {
  const open = (await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).length;
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields:
        open > 0
          ? { needsAttention: true, needsYouReason: questionsReason(now) }
          : { needsAttention: false, needsYouReason: null },
      ifUpdatedAt: ticket.updatedAt,
    },
    "system",
  );
  // The flag is already cleared: a failed note doesn't undo that.
  await tracker.addComment(ticket.projectId, ticket.id, said, "system").catch(() => undefined);
}
