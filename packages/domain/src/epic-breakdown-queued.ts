import type {
  EpicBreakdown,
  EventActor,
  Ticket,
  WatchdogQueue,
  WorkTracker,
} from "@andy/contracts";
import {
  createDraftedTickets,
  createSplitEpics,
  type ApprovalDeps,
  type EpicBreakdownDecided,
} from "./epic-breakdown-approval";
import { sendOn } from "./send-on";
import { linkSiblingBlockers } from "./sibling-links";
import type { TicketService } from "./tickets";

/**
 * An epic breakdown's approval run and its queued finish (AI-894, ADR-0300). With a queue, Andy's
 * approval records the claim and queues the rest; the queued callback
 * (`EpicBreakdownService.finishQueued`) runs it as the approver. The run itself is the same as an
 * inline approval: resumable, each ticket recorded as it lands under the lease.
 */

/** A queued approval counts as running this long before a worker takes its lease. */
export const BREAKDOWN_APPROVAL_QUEUED_MS = 5 * 60_000;
/** A held lease queues one more callback only this long after the approval was queued. */
const QUEUED_APPROVAL_WINDOW_MS = 30 * 60_000;

/** The queued approval callback's outcome. */
export type QueuedApprovalOutcome = "approved" | "not_queued" | "requeued" | "held";

type Queue = Pick<WatchdogQueue, "scheduleCheck">;

/**
 * True while an approval is creating the tickets: a worker's lease is live, or it was queued
 * under 5 minutes ago. An `approving` breakdown past both stopped part way: approving again
 * resumes it.
 */
export function breakdownApprovalRunning(
  breakdown: Pick<EpicBreakdown, "status" | "approvalLeaseUntil" | "approvalQueuedAt">,
  now: Date,
): boolean {
  if (breakdown.status !== "approving") return false;
  const t = now.getTime();
  if (breakdown.approvalLeaseUntil && Date.parse(breakdown.approvalLeaseUntil) > t) return true;
  const queuedAt = breakdown.approvalQueuedAt;
  return queuedAt !== null && Date.parse(queuedAt) + BREAKDOWN_APPROVAL_QUEUED_MS > t;
}

/** Queues the approval's callback at `at`; false (logged) when the queue call failed. */
export async function queueApproval(queue: Queue, epic: Ticket, at: string): Promise<boolean> {
  const fields = { projectId: epic.projectId, epic: epic.key };
  try {
    await queue.scheduleCheck({
      kind: "breakdown_approve",
      projectId: epic.projectId,
      epicId: epic.id,
      at,
    });
    log("epic breakdown approval queued", fields);
    return true;
  } catch (err) {
    log("epic breakdown approval not queued: running inline", { ...fields, error: String(err) });
    return false;
  }
}

/**
 * A held lease: one more callback at `atMs` while the 30-minute window after the approval was
 * queued lasts; past it (or with no queue) it is left to Andy's Finish approval. Never throws.
 */
export async function requeueApproval(
  queue: Queue | null,
  epic: Ticket,
  stored: EpicBreakdown,
  atMs: number,
): Promise<QueuedApprovalOutcome> {
  const queuedAt = Date.parse(stored.approvalQueuedAt ?? "");
  if (!queue || !(atMs - queuedAt <= QUEUED_APPROVAL_WINDOW_MS)) {
    log("queued epic breakdown approval left to Andy", {
      projectId: epic.projectId,
      epic: epic.key,
    });
    return "held";
  }
  return (await queueApproval(queue, epic, new Date(atMs).toISOString())) ? "requeued" : "held";
}

export interface RunApprovalDeps {
  approval: ApprovalDeps;
  tracker: WorkTracker;
  tickets: Pick<TicketService, "move" | "setUpNext">;
  /** A stamp-checked write against what was read. */
  write: (next: EpicBreakdown, read: EpicBreakdown) => Promise<EpicBreakdown>;
  leaseUntil: () => string;
  /** Withdraws the decided draft's open questions. */
  settle: (epic: Ticket, done: EpicBreakdown) => Promise<void>;
}

/** Creates, links and sends on the tickets and the kept split epics, then records the approval. */
export async function runApproval(
  deps: RunApprovalDeps,
  epic: Ticket,
  leased: EpicBreakdown,
  resuming: boolean,
  actor: EventActor,
): Promise<EpicBreakdownDecided> {
  let current = leased;
  const renew = async (patch: Partial<EpicBreakdown>) => {
    current = await deps.write(
      { ...current, ...patch, approvalLeaseUntil: deps.leaseUntil() },
      current,
    );
  };
  try {
    const made = await createDraftedTickets(deps.approval, epic, current, resuming, (ticketIds) =>
      renew({ ticketIds }),
    );
    await linkSiblingBlockers(deps.tracker, current.proposal.tickets, made, new Set(), actor);
    // AI-482, AI-639: each still in Ideas goes on, in draft order; before the approval is
    // recorded, so a failure resumes here.
    if (current.toUpNext)
      await sendOn(deps.tracker, deps.tickets, made, current.decidedBy ?? actor);
    const epics = await createSplitEpics(deps.approval, epic, current, (splitEpicIds) =>
      renew({ splitEpicIds }),
    );
    const done = await deps.write(
      { ...current, status: "approved", approvalLeaseUntil: null, approvalQueuedAt: null },
      current,
    );
    await deps.settle(epic, done);
    log("epic breakdown approved", {
      projectId: epic.projectId,
      epic: epic.key,
      tickets: made.length,
      upNext: done.toUpNext,
      splitEpics: epics.length,
    });
    return { breakdown: done, tickets: made, epics };
  } catch (err) {
    // Free the lease so approving again resumes at once; best effort (it runs out anyway).
    await deps.write({ ...current, approvalLeaseUntil: null }, current).catch(() => undefined);
    throw err;
  }
}

function log(message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "epic-breakdown", ...fields }),
  );
}
