import { CostTotals, StoredTicketCost, TicketCostBuild, isStaleCost } from "../entities/cost";
import type { TicketCostStore } from "../ports/ticket-costs";

/**
 * In-memory TicketCostStore. Each method reads and writes without an await in between, so
 * concurrent puts are atomic in one process, like the real store's transaction.
 */
export class InMemoryTicketCostStore implements TicketCostStore {
  private readonly costs = new Map<string, StoredTicketCost>();
  private readonly builds = new Map<string, TicketCostBuild>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async list(projectId: string, limit: number): Promise<StoredTicketCost[]> {
    const found = [...this.costs.values()].filter((c) => c.projectId === projectId);
    return structuredClone(found.slice(0, limit));
  }

  async listUpdatedSince(
    projectId: string,
    since: string,
    limit: number,
  ): Promise<{ costs: StoredTicketCost[]; complete: boolean }> {
    const matched = [...this.costs.values()].filter((c) => c.updatedAt >= since).slice(0, limit);
    return {
      costs: structuredClone(matched.filter((c) => c.projectId === projectId)),
      complete: matched.length < limit,
    };
  }

  async getBuild(projectId: string): Promise<TicketCostBuild | null> {
    return structuredClone(this.builds.get(projectId) ?? null);
  }

  async put(projectId: string, ticketId: string, totals: CostTotals): Promise<boolean> {
    const key = `${projectId}/${ticketId}`;
    const next = StoredTicketCost.parse({
      ...CostTotals.parse(totals),
      projectId,
      ticketId,
      updatedAt: this.now().toISOString(),
    });
    const stored = this.costs.get(key);
    if (stored && isStaleCost(stored, next)) return false;
    this.costs.set(key, next);
    return true;
  }

  async markBuilt(projectId: string, complete: boolean): Promise<TicketCostBuild> {
    const build = TicketCostBuild.parse({
      projectId,
      builtAt: this.now().toISOString(),
      complete,
    });
    this.builds.set(projectId, build);
    return structuredClone(build);
  }
}
