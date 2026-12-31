import {
  WorkTrackerError,
  type MergeWaitReason,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { FLAGGED_REASONS } from "./gate";
import { questionsReason } from "./needs-you-reason";

/**
 * AI-891: a build agent's PR that only Andy can merge (a protected path, say) is in his Needs-you
 * inbox (`merge_hold`) only while it is ready for that merge: its checks pass, it doesn't
 * conflict with main and no review finding is open. While a fix task or an update from main
 * works on it, Andy can't act, so the flag is cleared and the board card and ticket page say
 * what is being fixed. Gave-up states keep their own causes (`fix_cap`, `sync_stopped`,
 * `sync_cap`) and are never touched here.
 */

/** Verdict reasons the platform settles on its own: an update from main, a fix task. */
const BEING_FIXED: readonly MergeWaitReason[] = [
  "conflicts_with_default_branch",
  "open_review_findings",
];

/**
 * Whether the gate's reasons leave the PR for Andy alone: at least one flagged reason, nothing
 * else (no failed or running checks, draft, pending sync), and, when the verdict was read, no
 * conflict with main or open finding.
 */
export function readyForAndysMerge(
  gateReasons: readonly string[],
  verdictReasons: readonly MergeWaitReason[] | null,
): boolean {
  const flagged = (r: string) => (FLAGGED_REASONS as readonly string[]).includes(r);
  if (!gateReasons.some(flagged) || !gateReasons.every(flagged)) return false;
  return !(verdictReasons ?? []).some((r) => BEING_FIXED.includes(r));
}

/** `notReadyWhy` when the gate has no veto left: nothing is being fixed. */
const NO_VETO = "the merge check no longer vetoes it";

/** Plain words for why a held PR isn't ready for Andy's merge yet; null when it is. */
export function notReadyWhy(
  gateReasons: readonly string[],
  verdictReasons: readonly MergeWaitReason[] | null,
): string | null {
  if (readyForAndysMerge(gateReasons, verdictReasons)) return null;
  const v = verdictReasons ?? [];
  if (gateReasons.includes("checks_failed")) return "its checks failed";
  if (gateReasons.includes("required_check_missing")) return "a required check never reported";
  if (v.includes("open_review_findings")) return "a review finding is open";
  if (v.includes("conflicts_with_default_branch")) return "it conflicts with main";
  if (gateReasons.includes("sync_pending")) return "an update from main is running";
  if (gateReasons.includes("checks_pending")) return "its checks are running";
  if (gateReasons.includes("draft")) return "it is a draft";
  return gateReasons.length === 0 ? NO_VETO : "it isn't clean yet";
}

const PR_IN_NOTE = /\bPR #(\d+)\b/;

/**
 * Whether the ticket's Needs-you flag is a `merge_hold` about PR `number`. Notes name their PR
 * as "PR #<n>"; an older note naming none is about the ticket's own PR.
 */
export function mergeHoldFor(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason">,
  number: number,
): boolean {
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || reason?.kind !== "system" || reason.cause !== "merge_hold") {
    return false;
  }
  const named = PR_IN_NOTE.exec(reason.note)?.[1];
  return named === undefined || named === String(number);
}

/**
 * Clears the ticket's `merge_hold` flag about PR `number`, with a timeline comment saying why
 * (`why`, or null for a merged PR). Open questions stay as the reason. Returns false when there
 * was nothing to clear, or the ticket changed meanwhile (the next gate read clears it).
 */
export async function clearMergeHold(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment" | "listQuestions">,
  ticket: Ticket,
  number: number,
  why: string,
  now: Date,
): Promise<boolean> {
  if (!mergeHoldFor(ticket, number)) return false;
  const open = (await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).length;
  try {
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
  } catch (err) {
    // Changed meanwhile: the next gate read sees the new ticket and tries again.
    if (err instanceof WorkTrackerError && err.code === "conflict") return false;
    throw err;
  }
  const next =
    why === NO_VETO
      ? ""
      : " The platform is fixing it; it comes back for your merge once it is green and doesn't conflict with main.";
  await tracker
    .addComment(
      ticket.projectId,
      ticket.id,
      `PR #${number} left Needs-you: ${why}.${next}`,
      "system",
    )
    .catch(() => undefined);
  return true;
}
