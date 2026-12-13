import type { Firestore } from "@google-cloud/firestore";
import {
  TASK_EVAL_LIMITS,
  TaskEvalRun,
  WorkTrackerError,
  type TaskEvalStore,
} from "@andy/contracts";

/** The collection, spelled here: importing the `./index` barrel would be a cycle. */
const COLLECTION = "taskEvals";

/**
 * TaskEvalStore on Firestore (AI-700, ADR-0245), server-only (no client reads or writes):
 * `taskEvals/{id}`. `put` checks the stamp inside a transaction. `listRecent` orders by
 * `createdAt` (a single-field index Firestore keeps by default), capped at TASK_EVAL_LIMITS.listed.
 * Nothing here logs.
 */
export class FirestoreTaskEvalStore implements TaskEvalStore {
  constructor(private readonly db: Firestore) {}

  private coll() {
    return this.db.collection(COLLECTION);
  }

  async get(id: string): Promise<TaskEvalRun | null> {
    const data = (await this.coll().doc(id).get()).data();
    return data ? TaskEvalRun.parse(data) : null;
  }

  async put(run: TaskEvalRun, ifUpdatedAt: string | null): Promise<TaskEvalRun> {
    const r = TaskEvalRun.parse(run);
    const ref = this.coll().doc(r.id);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).get("updatedAt") as string | undefined;
      if ((stored ?? null) !== ifUpdatedAt) {
        throw new WorkTrackerError("conflict", `eval run ${r.id} changed since it was read`);
      }
      tx.set(ref, r);
      return r;
    });
  }

  async listRecent(limit: number): Promise<TaskEvalRun[]> {
    const n = Math.max(0, Math.min(limit, TASK_EVAL_LIMITS.listed));
    if (n === 0) return [];
    const snap = await this.coll().orderBy("createdAt", "desc").limit(n).get();
    return snap.docs.map((d) => TaskEvalRun.parse(d.data()));
  }
}
