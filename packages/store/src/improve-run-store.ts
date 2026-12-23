import type { Firestore } from "@google-cloud/firestore";
import { ImproveRun, type ImproveRunStore } from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/** gRPC ALREADY_EXISTS: `create()` on a document that exists. */
const ALREADY_EXISTS = 6;

/**
 * ImproveRunStore on Firestore (AI-1117, ADR-0513), server-only (no client reads or writes):
 * `projects/{projectId}/improveRuns/{week}`. `create` fails on an existing document, so two
 * passes in the same week start one task at most. Nothing here logs.
 */
export class FirestoreImproveRunStore implements ImproveRunStore {
  constructor(private readonly db: Firestore) {}

  private coll(projectId: string) {
    return typedCollection(this.db, collections.improveRuns.path(projectId), ImproveRun);
  }

  async get(projectId: string, week: string): Promise<ImproveRun | null> {
    return (await this.coll(projectId).doc(week).get()).data() ?? null;
  }

  /** AI-1119: newest week first; `week` has Firestore's automatic single-field index. */
  async list(projectId: string, limit: number): Promise<ImproveRun[]> {
    if (limit <= 0) return [];
    const snap = await this.coll(projectId).orderBy("week", "desc").limit(limit).get();
    return snap.docs.map((d) => d.data());
  }

  async create(run: ImproveRun): Promise<boolean> {
    const r = ImproveRun.parse(run);
    try {
      await this.coll(r.projectId).doc(r.week).create(r);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === ALREADY_EXISTS) return false;
      throw err;
    }
  }

  async put(run: ImproveRun): Promise<void> {
    const r = ImproveRun.parse(run);
    await this.coll(r.projectId).doc(r.week).set(r);
  }
}
