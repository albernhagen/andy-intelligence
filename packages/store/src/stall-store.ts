import type { Firestore } from "@google-cloud/firestore";
import {
  STALL_OPEN_READ_MAX,
  Stall,
  type FoundStall,
  type StallAction,
  type StallStore,
  recordedStalls,
  stallStartsSince,
  withStallAction,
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
      // AI-988: a stall that comes back keeps its earlier record's last action (its cooldown).
      const known = new Set(open.map((s) => s.ticketId));
      const others = found.filter((f) => !known.has(f.ticketId)).map((f) => col.doc(f.ticketId));
      const closed = others.length
        ? (await tx.getAll(...others)).flatMap((d) => {
            const s = d.data();
            return s && !s.open ? [s] : [];
          })
        : [];
      for (const s of recordedStalls(projectId, [...open, ...closed], found, unjudged, now)) {
        tx.set(col.doc(s.ticketId), s);
      }
    });
  }

  async setAction(projectId: string, ticketId: string, action: StallAction): Promise<void> {
    const ref = this.stalls(projectId).doc(ticketId);
    await this.db.runTransaction(async (tx) => {
      const row = (await tx.get(ref)).data();
      if (row) tx.set(ref, withStallAction(row, action));
    });
  }

  async startedSince(projectId: string, since: string): Promise<number> {
    // One single-field range query (a default index): every stall with a start since `since`
    // has its newest start (`lastStartAt`) since then too; its `starts` are counted here.
    const snap = await this.stalls(projectId)
      .where("lastStartAt", ">=", since)
      .limit(STALL_ACTIONS_READ_MAX)
      .get();
    // A read at its cap counts as the cap reached: no start past an unread count.
    if (snap.size >= STALL_ACTIONS_READ_MAX) return STALL_ACTIONS_READ_MAX;
    return stallStartsSince(
      snap.docs.map((d) => d.data()),
      since,
    );
  }
}

/** Stall actions one daily-cap count reads (ADR-0028). */
export const STALL_ACTIONS_READ_MAX = 200;
