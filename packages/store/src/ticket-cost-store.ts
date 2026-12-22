import type { Firestore } from "@google-cloud/firestore";
import {
  CostTotals,
  StoredTicketCost,
  TicketCostBuild,
  isStaleCost,
  type TicketCostStore,
} from "@andy/contracts";
import { zodConverter } from "./firestore";

/**
 * `ticketCosts/{projectId}|{ticketId}` and `ticketCostBuilds/{projectId}`: server-only, like
 * every collection (the rules deny all client access). New collections of derived data: nothing
 * to migrate, no SCHEMA_VERSION bump.
 */
export const TICKET_COSTS_COLLECTION = "ticketCosts";
export const TICKET_COST_BUILDS_COLLECTION = "ticketCostBuilds";

/**
 * One document per pair. Each part is percent-encoded, which leaves no "/" (not allowed in a
 * document id) and no "|", so the separator can't be confused with either part.
 */
export const costDocId = (projectId: string, ticketId: string) =>
  `${encodeURIComponent(projectId)}|${encodeURIComponent(ticketId)}`;

/** TicketCostStore on Firestore (AI-455, ADR-0183). */
export class FirestoreTicketCostStore implements TicketCostStore {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private costs() {
    return this.db
      .collection(TICKET_COSTS_COLLECTION)
      .withConverter(zodConverter(StoredTicketCost));
  }

  private build(projectId: string) {
    return this.db
      .collection(TICKET_COST_BUILDS_COLLECTION)
      .withConverter(zodConverter(TicketCostBuild))
      .doc(projectId);
  }

  async list(projectId: string, limit: number): Promise<StoredTicketCost[]> {
    // One equality filter on the automatic single-field index, bounded in the query (ADR-0028).
    const snap = await this.costs().where("projectId", "==", projectId).limit(limit).get();
    return snap.docs.map((d) => d.data());
  }

  async listUpdatedSince(
    projectId: string,
    since: string,
    limit: number,
  ): Promise<{ costs: StoredTicketCost[]; complete: boolean }> {
    // AI-957: one range on the automatic single-field index (no composite index); the project
    // is filtered here. Only records changed since the caller's last read match: a few.
    const snap = await this.costs().where("updatedAt", ">=", since).limit(limit).get();
    return {
      costs: snap.docs.map((d) => d.data()).filter((c) => c.projectId === projectId),
      complete: snap.size < limit,
    };
  }

  async getBuild(projectId: string): Promise<TicketCostBuild | null> {
    return (await this.build(projectId).get()).data() ?? null;
  }

  async put(projectId: string, ticketId: string, totals: CostTotals): Promise<boolean> {
    const parsed = CostTotals.parse(totals);
    const ref = this.costs().doc(costDocId(projectId, ticketId));
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if (stored && isStaleCost(stored, parsed)) return false;
      tx.set(
        ref,
        StoredTicketCost.parse({
          ...parsed,
          projectId,
          ticketId,
          updatedAt: this.now().toISOString(),
        }),
      );
      return true;
    });
  }

  async markBuilt(projectId: string, complete: boolean): Promise<TicketCostBuild> {
    const build = TicketCostBuild.parse({
      projectId,
      builtAt: this.now().toISOString(),
      complete,
    });
    await this.build(projectId).set(build);
    return build;
  }
}
