import { StoredTicketSnapshot, type TicketSnapshotStore } from "../ports/ticket-snapshots";

/** In-memory TicketSnapshotStore. */
export class InMemoryTicketSnapshotStore implements TicketSnapshotStore {
  private readonly snapshots = new Map<string, StoredTicketSnapshot>();

  async get(projectId: string): Promise<StoredTicketSnapshot | null> {
    return structuredClone(this.snapshots.get(projectId) ?? null);
  }

  async put(snapshot: StoredTicketSnapshot): Promise<void> {
    const parsed = StoredTicketSnapshot.parse(snapshot);
    this.snapshots.set(parsed.projectId, structuredClone(parsed));
  }
}
