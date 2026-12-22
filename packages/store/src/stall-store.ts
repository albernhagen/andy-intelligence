import type { Firestore } from "@google-cloud/firestore";
import {
  STALL_OPEN_READ_MAX,
  Stall,
  type FoundStall,
  type StallStore,
  recordedStalls,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/**
 * StallStore on Firestore (AI-987): `projects/{projectId}/stalls/{ticketId}`, one record per
 * stalled ticket. The open ones are read with one equality query (a single-field index Firestore
 * keeps by default); a check's writes go in one transaction, so two checks racing on a project
 * never leave a half-written result. Server-only data: no rules change.
 */
export class FirestoreStallStore implements StallStore {
  constructor(private readonly db: Firestore) {}

  private stalls(projectId: string) {
    return typedCollection(this.db, collections.stalls.path(projectId), Stall);
  }

  async listOpen(projectId: string, max = STALL_OPEN_READ_MAX): Promise<Stall[]> {
    const snap = await this.stalls(projectId)
      .where("open", "==", true)
      .limit(Math.min(max, STALL_OPEN_READ_MAX))
      .get();
    return snap.docs.map((d) => d.data()).sort((a, b) => a.ticketKey.localeCompare(b.ticketKey));
  }

  async record(
    projectId: string,
    found: readonly FoundStall[],
    unjudged: readonly string[],
    now: string,
  ): Promise<void> {
    const col = this.stalls(projectId);
    await this.db.runTransaction(async (tx) => {
      const open = (
        await tx.get(col.where("open", "==", true).limit(STALL_OPEN_READ_MAX))
      ).docs.map((d) => d.data());
      for (const s of recordedStalls(projectId, open, found, unjudged, now)) {
        tx.set(col.doc(s.ticketId), s);
      }
    });
  }
}
