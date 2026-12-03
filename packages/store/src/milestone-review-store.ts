import type { Firestore } from "@google-cloud/firestore";
import {
  MilestoneReview,
  OPEN_REVIEWS_MAX,
  WorkTrackerError,
  type MilestoneReviewStore,
} from "@andy/contracts";
import { collections, typedCollection } from "./index";

/**
 * MilestoneReviewStore on Firestore (AI-483, ADR-0200), server-only (no client reads or writes):
 * `projects/{projectId}/milestoneReviews/{milestoneId}`. `put` checks the stamp inside a
 * transaction. `listOpen` is one `in` query on `status` (a single-field index Firestore keeps by
 * default), capped at OPEN_REVIEWS_MAX. Nothing here logs.
 */
export class FirestoreMilestoneReviewStore implements MilestoneReviewStore {
  constructor(private readonly db: Firestore) {}

  private coll(projectId: string) {
    return typedCollection(this.db, collections.milestoneReviews.path(projectId), MilestoneReview);
  }

  async get(projectId: string, milestoneId: string): Promise<MilestoneReview | null> {
    return (await this.coll(projectId).doc(milestoneId).get()).data() ?? null;
  }

  async put(review: MilestoneReview, ifUpdatedAt: string | null): Promise<MilestoneReview> {
    const r = MilestoneReview.parse(review);
    const ref = this.coll(r.projectId).doc(r.milestoneId);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if ((stored?.updatedAt ?? null) !== ifUpdatedAt) {
        throw new WorkTrackerError(
          "conflict",
          `milestone ${r.milestoneId}'s review changed since it was read`,
        );
      }
      tx.set(ref, r);
      return r;
    });
  }

  async listOpen(projectId: string): Promise<MilestoneReview[]> {
    const snap = await this.coll(projectId)
      .where("status", "in", ["running", "waiting", "failed"])
      .limit(OPEN_REVIEWS_MAX)
      .get();
    return snap.docs.map((d) => d.data());
  }
}
