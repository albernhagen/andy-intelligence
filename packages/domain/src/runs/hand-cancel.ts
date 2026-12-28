import type { Run, WorkTracker } from "@andy/contracts";
import { log } from "./shared";

/** Why a build stopped by hand left Working, on the ticket and its stage move (≤ 300 characters). */
export const HAND_CANCEL_REASON =
  "Its build was cancelled by hand in GitHub Actions. Move it to Up next to build it again.";

/**
 * AI-1262: a build someone cancelled by hand in GitHub Actions just stops. Its ticket leaves
 * Working for Ideas (no Up next rank, so auto-refine and auto-build leave it alone) with a comment
 * saying how to build it again. Left in Working with no task, it would turn into a stall after
 * two hours and file a "Fix platform" ticket. Only a build ticket still In progress moves; anything
 * else (refine, sync, fix, a ticket already moved on) stays where it is. Logs, never throws.
 */
export async function stopCancelledBuild(tracker: WorkTracker, run: Run): Promise<boolean> {
  if (run.step !== "build" || !run.ticketId) return false;
  try {
    const ticket = await tracker.getTicket(run.projectId, run.ticketId);
    if (!ticket || ticket.archived || ticket.stage !== "in_progress") return false;
    await tracker.updateTicket(
      run.projectId,
      run.ticketId,
      {
        fields: { sentBackReason: HAND_CANCEL_REASON, upNextRank: null, upNextAt: null },
        stage: { to: "backlog", forced: false, reason: HAND_CANCEL_REASON },
      },
      "system",
    );
    await tracker.addComment(run.projectId, run.ticketId, HAND_CANCEL_REASON, "system");
    return true;
  } catch (err) {
    log("ERROR", "cancelled build's ticket not moved to Ideas", {
      runId: run.id,
      error: String(err),
    });
    return false;
  }
}
