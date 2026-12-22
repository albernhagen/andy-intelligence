import type { Firestore } from "@google-cloud/firestore";
import {
  SYSTEM_REVIEW_LIST_MAX,
  SYSTEM_REVIEW_SUMMARY_LIST_MAX,
  SystemReviewRun,
  SystemReviewSummary,
  type SystemReviewStore,
  type SystemReviewSummaryStore,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/**
 * SystemReviewStore on Firestore (AI-583, ADR-0218), server-only (no client reads or writes):
 * `projects/{projectId}/systemReviews/{runId}`. `put` compares `sourceVersion` inside a
 * transaction; `update` (AI-584) reads and writes in one. `list` orders by `ranAt` (a single-field index Firestore keeps by default).
 * Nothing here logs.
 */
export class FirestoreSystemReviewStore implements SystemReviewStore {
  constructor(private readonly db: Firestore) {}

  private coll(projectId: string) {
    return typedCollection(this.db, collections.systemReviews.path(projectId), SystemReviewRun);
  }

  async get(projectId: string, id: string): Promise<SystemReviewRun | null> {
    return (await this.coll(projectId).doc(id).get()).data() ?? null;
  }

  async put(run: SystemReviewRun): Promise<SystemReviewRun> {
    const r = SystemReviewRun.parse(run);
    const ref = this.coll(r.projectId).doc(r.id);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if (stored && stored.sourceVersion > r.sourceVersion) return stored;
      tx.set(ref, r);
      return r;
    });
  }

  async update(
    projectId: string,
    id: string,
    apply: (run: SystemReviewRun | null) => SystemReviewRun | null,
  ): Promise<SystemReviewRun | null> {
    const ref = this.coll(projectId).doc(id);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data() ?? null;
      const next = apply(stored);
      if (!next) return stored;
      const r = SystemReviewRun.parse(next);
      if (r.projectId !== projectId || r.id !== id)
        throw new Error("update must keep the run's id");
      tx.set(ref, r);
      return r;
    });
  }

  async list(projectId: string, limit: number): Promise<SystemReviewRun[]> {
    const n = Math.max(0, Math.min(limit, SYSTEM_REVIEW_LIST_MAX));
    if (n === 0) return [];
    const snap = await this.coll(projectId).orderBy("ranAt", "desc").limit(n).get();
    return snap.docs.map((d) => d.data());
  }
}

/**
 * SystemReviewSummaryStore on Firestore (AI-593, ADR-0230), server-only:
 * `projects/{projectId}/systemReviewSummaries/{week}`. `update` reads and writes in one
 * transaction; `list` orders by `week` (a default single-field index).
 */
export class FirestoreSystemReviewSummaryStore implements SystemReviewSummaryStore {
  constructor(private readonly db: Firestore) {}

  private coll(projectId: string) {
    return typedCollection(
      this.db,
      collections.systemReviewSummaries.path(projectId),
      SystemReviewSummary,
    );
  }

  async get(projectId: string, week: string): Promise<SystemReviewSummary | null> {
    return (await this.coll(projectId).doc(week).get()).data() ?? null;
  }

  async update(
    projectId: string,
    week: string,
    apply: (summary: SystemReviewSummary | null) => SystemReviewSummary | null,
  ): Promise<SystemReviewSummary | null> {
    const ref = this.coll(projectId).doc(week);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data() ?? null;
      const next = apply(stored);
      if (!next) return stored;
      const s = SystemReviewSummary.parse(next);
      if (s.projectId !== projectId || s.week !== week) {
        throw new Error("update must keep the summary's project and week");
      }
      tx.set(ref, s);
      return s;
    });
  }

  async list(projectId: string, limit: number): Promise<SystemReviewSummary[]> {
    const n = Math.max(0, Math.min(limit, SYSTEM_REVIEW_SUMMARY_LIST_MAX));
    if (n === 0) return [];
    const snap = await this.coll(projectId).orderBy("week", "desc").limit(n).get();
    return snap.docs.map((d) => d.data());
  }
}
