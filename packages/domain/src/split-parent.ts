import { WorkTrackerError, type Ticket, type WorkTracker } from "@andy/contracts";

/**
 * A split non-epic is a leftover: its work now lives in the new tickets (AI-1085, ADR-0396).
 * Tickets it blocked wait on every piece instead (a Cancelled blocker never counts as finished),
 * its open questions are withdrawn, then it closes as Cancelled with the links. Never a Sent back
 * label: nothing is left for Andy to act on.
 */
export async function closeSplitParent(
  tracker: Pick<WorkTracker, "updateTicket" | "listQuestions" | "withdrawQuestion">,
  ticket: Ticket,
  all: readonly Ticket[],
  keys: readonly string[],
  reason: string | null,
): Promise<void> {
  for (const t of all) {
    if (t.id === ticket.id || !t.blockedBy.includes(ticket.key)) continue;
    if (t.archived || t.stage === "done" || t.stage === "cancelled") continue;
    const blockedBy = [...new Set(t.blockedBy.flatMap((k) => (k === ticket.key ? keys : [k])))];
    await tracker.updateTicket(t.projectId, t.id, { fields: { blockedBy } }, "system");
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
