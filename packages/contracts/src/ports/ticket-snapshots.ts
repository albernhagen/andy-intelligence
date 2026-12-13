import { z } from "zod";
import { Id, Ticket, Timestamp } from "../entities";

// ── TicketSnapshotStore ──────────────────────────────────────────────────────
// Each project's tickets as one instance last held them (AI-903, ADR-0302): a new instance (a
// deploy or a start from idle) loads this in a few reads, then reads only the tickets changed
// since, instead of reading every ticket. Derived data: a missing or unreadable snapshot is
// rebuilt by a full read. Storage only: when a snapshot is trusted lives in @andy/domain.

/** Tickets one stored snapshot holds; a bigger project isn't stored and reads in full (ADR-0028). */
export const MAX_SNAPSHOT_TICKETS = 20_000;

export const StoredTicketSnapshot = z.object({
  projectId: Id,
  /** Every ticket of the project, archived too, in no promised order. */
  tickets: z.array(Ticket).max(MAX_SNAPSHOT_TICKETS),
  /** The newest `updatedAt` among them ("" for none): changes are read from just before it. */
  newest: z.union([Timestamp, z.literal("")]),
  /** When every ticket was last read from the tracker; past six hours it is read again. */
  fullReadAt: Timestamp,
  /** When this copy was stored. */
  savedAt: Timestamp,
});
export type StoredTicketSnapshot = z.infer<typeof StoredTicketSnapshot>;

export interface TicketSnapshotStore {
  /** The project's stored snapshot, or null when none is stored or it can't be read. */
  get(projectId: string): Promise<StoredTicketSnapshot | null>;
  /** Stores the snapshot, replacing the project's. Throws on an invalid or oversized one. */
  put(snapshot: StoredTicketSnapshot): Promise<void>;
}
