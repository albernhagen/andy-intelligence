import type { NeedsYouCause, PullRequest, Run, Ticket, WorkTracker } from "@andy/contracts";
import { SYNC_STOP_OUTCOMES } from "@andy/contracts";
import { questionsReason } from "./needs-you-reason";

/**
 * AI-786: the Needs-you flags an update from main leaves on a ticket (`sync_stopped`, `sync_cap`)
 * say its PR conflicts with main. They are true when set and stale once the PR stops conflicting
 * (a thread merged main by hand, or someone pushed a fix), so the web UI must drop them then, not
 * wait for the next stop to replace them.
 */

/** Causes that say "its PR conflicts with main". */
export const SYNC_FLAG_CAUSES: readonly NeedsYouCause[] = ["sync_stopped", "sync_cap"];

/** How long a stop holds its PR head (AI-786): after this, one more update from main may try. */
export const SYNC_STOP_HOLD_MS = 24 * 3_600_000;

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
 * Whether a stop still holds PR `pullRequest` on `headSha` (AI-786): its newest finished update
 * from main stopped on that head less than `SYNC_STOP_HOLD_MS` ago. An older stop lets one more
 * try in, so a stop caused by a platform fault since fixed (PR 759's sandbox) doesn't hold the PR
 * forever; the daily cap still bounds the spend. Runs: newest first, as the run store lists them.
 */
export function stopHolds(
  runs: readonly Run[],
  pullRequest: string,
  headSha: string,
  now: Date,
): boolean {
  const last = runs.find(
    (r) => r.step === "sync" && r.syncRun?.pullRequest === pullRequest && r.syncRun.outcome != null,
  );
  const record = last?.syncRun;
  if (!record?.outcome || !SYNC_STOP_OUTCOMES.includes(record.outcome)) return false;
  if (record.headSha !== headSha) return false;
  const at = Date.parse(last?.endedAt ?? last?.createdAt ?? "");
  return Number.isFinite(at) && now.getTime() - at < SYNC_STOP_HOLD_MS;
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
): Promise<boolean> {
  if (!syncFlagFor(ticket, number)) return false;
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
  await tracker.addComment(
    ticket.projectId,
    ticket.id,
    `PR #${number} no longer conflicts with main, so its "update from main stopped" flag is cleared.`,
    "system",
  );
  return true;
}
