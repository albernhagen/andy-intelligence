import type { Firestore } from "@google-cloud/firestore";
import {
  PullReviews,
  ReviewDispatchState,
  type ReviewDispatchLedger,
  type ReviewTextsOf,
} from "@andy/contracts";

const REVIEW_DISPATCHES_COLLECTION = "reviewDispatches";

/**
 * ReviewDispatchLedger on Firestore (AI-1433): `reviewDispatches/{projectId}` holds the project's
 * records, updated in a transaction so two instances can't start the same review twice or pass a
 * cap; `reviewDispatches/{projectId}|{repo}|{pull or sha}` holds one PR's or one commit's
 * newest reviews. Server-only (the rules deny every client access).
 */
export class FirestoreReviewDispatchLedger implements ReviewDispatchLedger {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own collection. */
    private readonly collection = REVIEW_DISPATCHES_COLLECTION,
  ) {}

  private doc(projectId: string) {
    return this.db.collection(this.collection).doc(projectId);
  }

  /** A repo name's `/` can't be in a document id. */
  private reviewsDoc(projectId: string, repo: string, of: ReviewTextsOf) {
    const name = repo.toLowerCase().replace("/", ":");
    return this.db.collection(this.collection).doc(`${projectId}|${name}|${of}`);
  }

  async get(projectId: string): Promise<ReviewDispatchState | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? ReviewDispatchState.parse(data) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: ReviewDispatchState | null) => { state: ReviewDispatchState; result: T },
  ): Promise<T> {
    const doc = this.doc(projectId);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(doc)).data();
      const { state, result } = change(stored ? ReviewDispatchState.parse(stored) : null);
      tx.set(doc, ReviewDispatchState.parse(state));
      return result;
    });
  }

  async getReviews(projectId: string, repo: string, of: ReviewTextsOf): Promise<PullReviews> {
    const data = (await this.reviewsDoc(projectId, repo, of).get()).data();
    return PullReviews.parse(data?.reviews ?? []);
  }

  async putReviews(
    projectId: string,
    repo: string,
    of: ReviewTextsOf,
    reviews: PullReviews,
  ): Promise<void> {
    const doc = this.reviewsDoc(projectId, repo, of);
    const parsed = PullReviews.parse(reviews);
    if (parsed.length === 0) await doc.delete();
    else await doc.set({ reviews: parsed });
  }
}
