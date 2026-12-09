import type { EventActor, Ticket, WorkTracker } from "@andy/contracts";
import { DomainError } from "./errors";
import type { TicketService } from "./tickets";

/**
 * AI-639: an approved plan's stories go on to build without another click. Each one still in
 * Ideas, in draft order: Definition of Ready met → Ready (auto-build takes it); otherwise →
 * Up next (auto-refine readies it). Epics never move (their state follows their stories), and a
 * story moved since it was created is left where it is. Shared by milestone interview accept and
 * epic breakdown approval, so both paths behave the same in every project.
 */
export async function sendOn(
  tracker: Pick<WorkTracker, "getTicket">,
  tickets: Pick<TicketService, "move" | "setUpNext">,
  made: readonly Ticket[],
  actor: EventActor,
): Promise<void> {
  for (const t of made) {
    if (t.type === "epic") continue;
    const now = await tracker.getTicket(t.projectId, t.id);
    if (!now || now.stage !== "backlog" || now.upNextRank !== null || now.archived) continue;
    try {
      await tickets.move(t.projectId, t.id, "ready", actor);
    } catch (err) {
      if (!(err instanceof DomainError) || err.code !== "dor_not_met") throw err;
      await tickets.setUpNext(t.projectId, t.id, { upNext: true }, actor);
    }
  }
}
