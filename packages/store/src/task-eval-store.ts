import type { Firestore } from "@google-cloud/firestore";
import {
  TASK_EVAL_LIMITS,
  TaskEvalCandidate,
  TaskEvalRun,
  WorkTrackerError,
  type TaskEvalStore,
} from "@andy/contracts";

/** The collection, spelled here: importing the `./index` barrel would be a cycle. */
const COLLECTION = "taskEvals";
/** AI-944: recorded eval cases, keyed `<projectId>_<ticketKey>`. */
export const TASK_EVAL_CASES_COLLECTION = "taskEvalCases";

/**
 * TaskEvalStore on Firestore (AI-700, ADR-0245), server-only (no client reads or writes):
 * `taskEvals/{id}`. `put` checks the stamp inside a transaction. `listRecent` orders by
 * `createdAt` (a single-field index Firestore keeps by default), capped at TASK_EVAL_LIMITS.listed.
 * AI-944: recorded cases in `taskEvalCases/{projectId_ticketKey}`; a project's active ones are read
 * with two equality filters (served without a composite index) and sorted here.
 * Nothing here logs.
 */
export class FirestoreTaskEvalStore implements TaskEvalStore {
  constructor(private readonly db: Firestore) {}

  private coll() {
    return this.db.collection(COLLECTION);
  }

  private cases() {
    return this.db.collection(TASK_EVAL_CASES_COLLECTION);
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

  async getCandidate(id: string): Promise<TaskEvalCandidate | null> {
    const data = (await this.cases().doc(id).get()).data();
    return data ? TaskEvalCandidate.parse(data) : null;
  }

  async putCandidate(candidate: TaskEvalCandidate): Promise<TaskEvalCandidate> {
    const c = TaskEvalCandidate.parse(candidate);
    await this.cases().doc(c.id).set(c);
    return c;
  }

  async listCandidates(limit: number): Promise<TaskEvalCandidate[]> {
    const n = Math.max(0, Math.min(limit, TASK_EVAL_LIMITS.casesListed));
    if (n === 0) return [];
    const snap = await this.cases().orderBy("createdAt", "desc").limit(n).get();
    return snap.docs.map((d) => TaskEvalCandidate.parse(d.data()));
  }

  async listActiveCandidates(projectId: string): Promise<TaskEvalCandidate[]> {
    const snap = await this.cases()
      .where("projectId", "==", projectId)
      .where("state", "==", "active")
      .limit(TASK_EVAL_LIMITS.activeCaseReads)
      .get();
    return snap.docs
      .map((d) => TaskEvalCandidate.parse(d.data()))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listWaitingCandidates(
    projectId: string,
    stateReason: string | null,
  ): Promise<TaskEvalCandidate[]> {
    // Three equality filters: still served without a composite index.
    const snap = await this.cases()
      .where("projectId", "==", projectId)
      .where("state", "==", "candidate")
      .where("stateReason", "==", stateReason)
      .limit(TASK_EVAL_LIMITS.activeCaseReads)
      .get();
    return snap.docs
      .map((d) => TaskEvalCandidate.parse(d.data()))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }
}
