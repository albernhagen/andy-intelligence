import { compareRanks, type Ticket, type WorkTracker } from "@andy/contracts";
import { rankBetween } from "./ranks";

/**
 * AI-1080 (ADR-0392): a split of a ticket that Andy or a plan put in Up next sends its new
 * tickets on to Up next, so pulled-forward work keeps going. A ticket an agent created (an
 * earlier split's piece) splits into Ideas: splitting never chains past one level, which caps
 * the refines one Up next ticket can start at its own plus `REFINE_LIMITS.maxChildren`.
 */
export async function splitToUpNext(
  tracker: Pick<WorkTracker, "listEvents">,
  ticket: Ticket,
): Promise<boolean> {
  if (ticket.upNextRank === null) return false;
  const [created] = await tracker.listEvents(ticket.projectId, ticket.id);
  return created !== undefined && !created.actor.startsWith("agent:");
}

/**
 * The new tickets take the parent's place in Up next, in the split's order: ranked after the
 * parent and before the next Up next ticket. One still in Ideas is moved; one already in Up
 * next (a replay) or moved out of the Backlog since it was created is left where it is.
 */
export async function takeParentsPlace(
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket">,
  parent: Ticket,
  all: readonly Ticket[],
  made: readonly Ticket[],
  now: Date,
): Promise<void> {
  if (parent.upNextRank === null) return;
  const parentRank = parent.upNextRank;
  const after =
    all
      .filter((t) => t.id !== parent.id && t.stage === "backlog" && !t.archived)
      .flatMap((t) => t.upNextRank ?? [])
      .filter((r) => compareRanks(r, parentRank) > 0)
      .sort(compareRanks)[0] ?? null;
  let last = parentRank;
  const at = now.toISOString();
  for (const child of made) {
    const fresh = await tracker.getTicket(child.projectId, child.id);
    if (!fresh || fresh.archived || fresh.stage !== "backlog" || fresh.upNextRank !== null) {
      continue;
    }
    const rank = rankBetween(last, after);
    await tracker.updateTicket(
      fresh.projectId,
      fresh.id,
      { fields: { upNextRank: rank, upNextAt: at, sentBackReason: null } },
      "system",
    );
    last = rank;
  }
}
