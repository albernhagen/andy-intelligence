import type { Firestore } from "@google-cloud/firestore";
import {
  STALL_ACTED_READ_MAX,
  STALL_CLOSED_READ_MAX,
  STALL_OPEN_READ_MAX,
  Stall,
  type FoundStall,
  type StallAction,
  type StallLadder,
  type StallStore,
  ladderOf,
  recordedStalls,
  sameLadder,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/**
 * StallStore on Firestore (AI-987): `projects/{projectId}/stalls/{ticketId}`, one record per
 * stalled ticket. The open ones are read with one equality query (a single-field index Firestore
 * keeps by default); a check's writes go in one transaction, so two checks racing on a project
 * never leave a half-written result. Server-only data: no rules change. AI-988: the daily cap reads
 * records by `action.at`, a range on one field, which Firestore's default single-field index serves.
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
      // The found tickets' own records, open or closed, so a repair's action carries over.
      const refs = found.map((f) => col.doc(f.ticketId));
      const known = refs.length
        ? (await tx.getAll(...refs)).flatMap((d) => {
            const data = d.exists ? d.data() : undefined;
            return data ? [data] : [];
          })
        : [];
      for (const s of recordedStalls(projectId, { open, known }, found, unjudged, now)) {
        tx.set(col.doc(s.ticketId), s);
      }
    });
  }

  async setAction(projectId: string, ticketId: string, action: StallAction): Promise<void> {
    const ref = this.stalls(projectId).doc(ticketId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const row = snap.exists ? snap.data() : undefined;
      if (row) tx.set(ref, { ...row, action });
    });
  }

  /** AI-1065: the ladder's compare-and-set, in one transaction on the stall's record. */
  async writeLadder(
    projectId: string,
    ticketId: string,
    expected: StallLadder | null,
    next: StallLadder,
  ): Promise<boolean> {
    const ref = this.stalls(projectId).doc(ticketId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const row = snap.exists ? snap.data() : undefined;
      if (!row?.open || row.firstSeenAt !== next.stallSince) return false;
      if (!sameLadder(ladderOf(row), expected)) return false;
      tx.set(ref, { ...row, ladder: next });
      return true;
    });
  }

  async listActedSince(
    projectId: string,
    since: string,
    max = STALL_ACTED_READ_MAX,
  ): Promise<Stall[]> {
    const snap = await this.stalls(projectId)
      .where("action.at", ">=", since)
      .orderBy("action.at")
      .limit(Math.min(max, STALL_ACTED_READ_MAX))
      .get();
    return snap.docs.map((d) => d.data());
  }

  /** AI-1065: a range on `closedAt`, served by Firestore's default single-field index. */
  async listClosedSince(
    projectId: string,
    since: string,
    max = STALL_CLOSED_READ_MAX,
  ): Promise<Stall[]> {
    const snap = await this.stalls(projectId)
      .where("closedAt", ">=", since)
      .orderBy("closedAt")
      .limit(Math.min(max, STALL_CLOSED_READ_MAX))
      .get();
    return snap.docs.map((d) => d.data());
  }
}
