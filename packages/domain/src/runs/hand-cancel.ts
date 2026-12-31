import type { Run, WorkTracker } from "@andy/contracts";
import { log } from "./shared";

/** Why a build stopped by hand left Working, on the ticket and its stage move (≤ 300 characters). */
export const HAND_CANCEL_REASON =
  "Its build was cancelled by hand in GitHub Actions. Move it to Up next to build it again.";

/** The same for a live check (AI-1468). */
export const LIVE_CHECK_CANCEL_REASON =
  "Its live check was cancelled by hand in GitHub Actions. Move it to Up next to check it again.";

const REASONS: Partial<Record<Run["step"], string>> = {
  build: HAND_CANCEL_REASON,
  "live-check": LIVE_CHECK_CANCEL_REASON,
};

/**
 * AI-1262: a build or live check someone cancelled by hand in GitHub Actions just stops. Its ticket leaves
 * Working for Ideas (no Up next rank, so auto-refine and auto-build leave it alone) with a comment
 * saying how to start it again. Left in Working with no task, it would turn into a stall after
 * two hours and file a "Fix platform" ticket. Only a ticket still In progress moves; anything
 * else (refine, sync, fix, a ticket already moved on) stays where it is. Logs, never throws.
 */
export async function stopCancelledTask(tracker: WorkTracker, run: Run): Promise<boolean> {
  const reason = REASONS[run.step];
  if (!reason || !run.ticketId) return false;
  try {
    const ticket = await tracker.getTicket(run.projectId, run.ticketId);
    if (!ticket || ticket.archived || ticket.stage !== "in_progress") return false;
    await tracker.updateTicket(
      run.projectId,
      run.ticketId,
      {
        fields: { sentBackReason: reason, upNextRank: null, upNextAt: null },
        stage: { to: "backlog", forced: false, reason },
      },
      "system",
    );
    await tracker.addComment(run.projectId, run.ticketId, reason, "system");
    return true;
  } catch (err) {
    log("ERROR", "cancelled task's ticket not moved to Ideas", {
      runId: run.id,
      error: String(err),
    });
    return false;
  }
}
