import type { Firestore } from "@google-cloud/firestore";
import { CHANGE_RECORD_LIMITS, ChangeRecord, type ChangeRecordStore } from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/** gRPC ALREADY_EXISTS: `create()` on a document that exists. */
const ALREADY_EXISTS = 6;

/**
 * ChangeRecordStore on Firestore (AI-941, ADR-0507), server-only (no client reads or writes):
 * `projects/{sourceProjectId}/changeRecords/{id}`. `create` fails on an existing document, so a
 * redelivered merge writes nothing. `listDue` filters and orders on `dueAt` and `listForSource`
 * orders on `mergedAt`: single-field indexes Firestore keeps by default, no composite index. A
 * decided record's `dueAt` is null, which a string range filter never matches. Nothing here logs.
 */
export class FirestoreChangeRecordStore implements ChangeRecordStore {
  constructor(private readonly db: Firestore) {}

  private coll(projectId: string) {
    return typedCollection(this.db, collections.changeRecords.path(projectId), ChangeRecord);
  }

  async create(record: ChangeRecord): Promise<boolean> {
    const r = ChangeRecord.parse(record);
    try {
      await this.coll(r.sourceProjectId).doc(r.id).create(r);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === ALREADY_EXISTS) return false;
      throw err;
    }
  }

  async get(sourceProjectId: string, id: string): Promise<ChangeRecord | null> {
    return (await this.coll(sourceProjectId).doc(id).get()).data() ?? null;
  }

  async put(record: ChangeRecord): Promise<void> {
    const r = ChangeRecord.parse(record);
    await this.coll(r.sourceProjectId).doc(r.id).set(r);
  }

  async listDue(sourceProjectId: string, at: string, limit: number): Promise<ChangeRecord[]> {
    const n = Math.max(0, limit);
    if (n === 0) return [];
    const snap = await this.coll(sourceProjectId)
      .where("dueAt", "<=", at)
      .orderBy("dueAt")
      .limit(n)
      .get();
    return snap.docs.map((d) => d.data());
  }

  async listForSource(sourceProjectId: string, limit: number): Promise<ChangeRecord[]> {
    const n = Math.max(0, Math.min(limit, CHANGE_RECORD_LIMITS.listed));
    if (n === 0) return [];
    const snap = await this.coll(sourceProjectId).orderBy("mergedAt", "desc").limit(n).get();
    return snap.docs.map((d) => d.data());
  }
}
