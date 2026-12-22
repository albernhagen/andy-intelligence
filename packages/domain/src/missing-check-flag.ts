import type { PrFixState, PullRequest, Ticket, WorkTracker } from "@andy/contracts";
import { MISSING_CHECK_AFTER_MS } from "./missing-checks";
import { flagForAndy, questionsReason } from "./needs-you-reason";

/** Check names listed in one note; branch rules rarely miss more. */
const MAX_NAMED = 5;
/** A check name's characters in the note (GitHub allows long ones). */
const MAX_NAME = 80;

/** The note for a `required_check_missing` flag (AI-994): which checks, why, and what settles it. */
export function missingCheckNote(number: number, names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED).map((n) => `\`${n.slice(0, MAX_NAME)}\``);
  const more = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : "";
  const what = names.length === 1 ? "required check" : "required checks";
  const minutes = MISSING_CHECK_AFTER_MS / 60_000;
  return (
    `Needs you: PR #${number} waits on the ${what} ${shown.join(", ")}${more}, which never reported on its latest commit, ` +
    `${minutes} minutes after every other check finished. The branch rules probably name a check no workflow runs any more, ` +
    `or a workflow skipped this PR. Remove or rename it in the repository's branch rules; the merge check passes on its next read. ` +
    `No fix task starts for it.`
  );
}

/**
 * The fix look's answer on a head (AI-994). With checks `missing`: records
 * `prFix.waiting = required_check_missing` and flags the ticket, once per head
 * (`missingFlaggedHeadSha`); no fix task starts. With none missing (the check reported, or the
 * branch rules dropped it) after such a wait: clears the wait and the ticket's flag about this PR.
 */
export async function settleMissing(
  tracker: Pick<WorkTracker, "addComment" | "updateTicket" | "listQuestions">,
  ticket: Ticket,
  pr: Pick<PullRequest, "number" | "headSha">,
  missing: readonly string[],
  fix: { state: PrFixState; set: (patch: Partial<PrFixState>) => Promise<void> },
): Promise<void> {
  if (missing.length === 0) {
    if (fix.state.waiting !== "required_check_missing") return;
    await fix.set({ waiting: null });
    await clearMissingFlag(tracker, ticket, pr.number);
    return;
  }
  if (fix.state.missingFlaggedHeadSha === pr.headSha) return;
  await fix.set({
    wantedHeadSha: null,
    waiting: "required_check_missing",
    missingFlaggedHeadSha: pr.headSha,
  });
  await flagForAndy(
    tracker,
    ticket,
    "required_check_missing",
    missingCheckNote(pr.number, missing),
  );
}

/** Clears the ticket's `required_check_missing` flag about PR `number`; open questions stay the ask. */
async function clearMissingFlag(
  tracker: Pick<WorkTracker, "addComment" | "updateTicket" | "listQuestions">,
  ticket: Ticket,
  number: number,
): Promise<void> {
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || reason?.kind !== "system") return;
  if (reason.cause !== "required_check_missing" || !reason.note.includes(`PR #${number} `)) return;
  const open = (await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).length;
  const now = new Date();
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields:
        open > 0
          ? { needsAttention: true, needsYouReason: questionsReason(now) }
          : { needsAttention: false, needsYouReason: null },
    },
    "system",
  );
  await tracker.addComment(
    ticket.projectId,
    ticket.id,
    `PR #${number} left Needs-you: its required checks all reported, or the branch rules no longer require the missing one.`,
    "system",
  );
}
