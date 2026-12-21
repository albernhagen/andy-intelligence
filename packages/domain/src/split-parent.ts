import { WorkTrackerError, type Ticket, type WorkTracker } from "@andy/contracts";

/**
 * A split non-epic is a leftover: its work now lives in the new tickets (AI-1085, ADR-0396).
 * Tickets it blocked wait on every piece instead (a Cancelled blocker never counts as finished),
 * its open questions are withdrawn, then it closes as Cancelled with the links. Never a Sent back
 * label: nothing is left for Andy to act on.
 */
export async function closeSplitParent(
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket" | "listQuestions" | "withdrawQuestion">,
  ticket: Ticket,
  all: readonly Ticket[],
  keys: readonly string[],
  reason: string | null,
): Promise<void> {
  for (const seen of all) {
    if (seen.id === ticket.id || !seen.blockedBy.includes(ticket.key)) continue;
    await repoint(tracker, seen, ticket.key, keys);
  }
  for (const q of await tracker.listQuestions({ ticketId: ticket.id, status: "open" })) {
    await tracker.withdrawQuestion(q.id, "system").catch((err: unknown) => {
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    });
  }
  const why = `Split into ${keys.join(", ")}${reason ? `: ${reason}` : ""}`;
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields: { upNextRank: null, upNextAt: null, needsAttention: false, sentBackReason: null },
      stage: { to: "cancelled", forced: false, reason: why.slice(0, 500) },
    },
    "system",
  );
}

/**
 * Swaps `from` for `to` in one dependent's `blockedBy`. Re-reads first (`all` predates the
 * children) and writes with `ifUpdatedAt`, so an edit Andy made meanwhile is never overwritten;
 * a write that loses that race reads again and retries once.
 */
async function repoint(
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket">,
  seen: Ticket,
  from: string,
  to: readonly string[],
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const t = await tracker.getTicket(seen.projectId, seen.id);
    if (!t || !t.blockedBy.includes(from)) return;
    if (t.archived || t.stage === "done" || t.stage === "cancelled") return;
    const blockedBy = [...new Set(t.blockedBy.flatMap((k) => (k === from ? to : [k])))];
    try {
      await tracker.updateTicket(
        t.projectId,
        t.id,
        { fields: { blockedBy }, ifUpdatedAt: t.updatedAt },
        "system",
      );
      return;
    } catch (err) {
      if (attempt > 0 || !(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    }
  }
}
