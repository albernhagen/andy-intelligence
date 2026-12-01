import type { CostTotals, StoredTicketCost, TicketCostBuild } from "../entities/cost";

// ── TicketCostStore ──────────────────────────────────────────────────────────
// Each ticket's cost totals over its finished agent tasks (AI-455, ADR-0183): one small record
// per ticket, so an epic, milestone or board roll-up is one bounded read per project. Storage
// only: what the totals are and when they are rewritten live in @andy/domain. Derived data: the
// agent tasks stay the source, and every record can be rebuilt from them.

export interface TicketCostStore {
  /**
   * The project's records, at most `limit`, in no promised order. `limit` records back means
   * some tickets may be missing.
   */
  list(projectId: string, limit: number): Promise<StoredTicketCost[]>;
  /** Null until `markBuilt`: the project's past tasks haven't been totalled yet. */
  getBuild(projectId: string): Promise<TicketCostBuild | null>;
  /**
   * Stores the ticket's totals and stamps `updatedAt`, atomically, unless they are older than
   * the stored ones (`isStaleCost`: fewer finished tasks, or as many with more of them unknown):
   * that write is dropped. Returns whether it was written.
   */
  put(projectId: string, ticketId: string, totals: CostTotals): Promise<boolean>;
  /** Records that the project's past tasks were totalled. A later call replaces the record. */
  markBuilt(projectId: string, complete: boolean): Promise<TicketCostBuild>;
}
