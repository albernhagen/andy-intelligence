import type { PrFixState, PullRequest, Ticket, WorkTracker } from "@andy/contracts";
import { MISSING_CHECK_AFTER_MS } from "./missing-checks";
import { flagForAndy } from "./needs-you-reason";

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
 * The fix look's answer to an unsettled head (AI-994): with checks `missing`, records
 * `prFix.waiting = required_check_missing` and flags the ticket, once per head
 * (`missingFlaggedHeadSha`); no fix task starts. Always null: nothing started.
 */
export async function flagMissingOnce(
  tracker: Pick<WorkTracker, "addComment" | "updateTicket">,
  ticket: Ticket,
  pr: Pick<PullRequest, "number" | "headSha">,
  missing: readonly string[],
  fix: { state: PrFixState; set: (patch: Partial<PrFixState>) => Promise<void> },
): Promise<null> {
  if (missing.length === 0 || fix.state.missingFlaggedHeadSha === pr.headSha) return null;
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
  return null;
}
