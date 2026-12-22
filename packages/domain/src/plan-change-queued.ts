import type { PlanChange, WatchdogQueue } from "@andy/contracts";

/**
 * A plan change approval's queued finish (AI-896, ADR-0300). With a queue, Andy's approval records
 * the claim and queues the rest; the queued callback (`PlanChangeService.finishQueued`) runs it as
 * the approver. The run itself is the same as an inline approval: resumable, each record saved as
 * it lands under the lease.
 */

/** A queued approval counts as running this long before a worker takes its lease. */
export const PLAN_APPROVAL_QUEUED_MS = 5 * 60_000;
/** A held lease queues one more callback only this long after the approval was queued. */
const QUEUED_APPROVAL_WINDOW_MS = 30 * 60_000;

/** The queued approval callback's outcome. */
export type QueuedPlanApprovalOutcome = "approved" | "not_queued" | "requeued" | "held";

type Queue = Pick<WatchdogQueue, "scheduleCheck">;

/**
 * True while an approval is creating the records: a worker's lease is live, or it was queued
 * under 5 minutes ago. An `approving` plan change past both stopped part way: approving again
 * (Finish approval) resumes it.
 */
export function planChangeApprovalRunning(
  change: Pick<PlanChange, "status" | "approvalLeaseUntil" | "approvalQueuedAt"> | null | undefined,
  now: Date,
): boolean {
  if (change?.status !== "approving") return false;
  const t = now.getTime();
  if (change.approvalLeaseUntil && Date.parse(change.approvalLeaseUntil) > t) return true;
  const queuedAt = change.approvalQueuedAt;
  return !!queuedAt && Date.parse(queuedAt) + PLAN_APPROVAL_QUEUED_MS > t;
}

/** A plan change approval Andy claimed and queued, with its approver; null when there is none. */
export function queuedClaim(
  change: PlanChange | null | undefined,
): (PlanChange & { decidedBy: NonNullable<PlanChange["decidedBy"]> }) | null {
  if (change?.status !== "approving" || !change.proposal || !change.approvalQueuedAt) return null;
  const by = change.decidedBy;
  return by ? { ...change, decidedBy: by } : null;
}

/** Queues the approval's callback at `at`; false (logged) when the queue call failed. */
export async function queuePlanApproval(
  queue: Queue,
  projectId: string,
  at: string,
): Promise<boolean> {
  try {
    await queue.scheduleCheck({ kind: "plan_approve", projectId, at });
    log("plan change approval queued", { projectId });
    return true;
  } catch (err) {
    log("plan change approval not queued: running inline", { projectId, error: String(err) });
    return false;
  }
}

/**
 * A held lease: one more callback at `atMs` while the 30-minute window after the approval was
 * queued lasts; past it (or with no queue) it is left to Andy's Finish approval. Never throws.
 */
export async function requeuePlanApproval(
  queue: Queue | null,
  projectId: string,
  stored: PlanChange,
  atMs: number,
): Promise<QueuedPlanApprovalOutcome> {
  const queuedAt = Date.parse(stored.approvalQueuedAt ?? "");
  if (!queue || !(atMs - queuedAt <= QUEUED_APPROVAL_WINDOW_MS)) {
    log("queued plan change approval left to Andy", { projectId });
    return "held";
  }
  const at = new Date(atMs).toISOString();
  return (await queuePlanApproval(queue, projectId, at)) ? "requeued" : "held";
}

function log(message: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ severity: "INFO", message, component: "plan-change", ...fields }));
}
