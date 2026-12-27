import type { Firestore } from "@google-cloud/firestore";
import { IdeaReview, type IdeaReviewStore } from "@andy/contracts";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";

/**
 * IdeaReviewStore on Firestore (AI-1292, ADR-0618): one document per project,
 * `config/idea-review-{projectId}`, replaced by each review. Server-only (the rules deny every
 * client access).
 */
export class FirestoreIdeaReviewStore implements IdeaReviewStore {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own prefix. */
    private readonly prefix = "idea-review",
  ) {}

  private doc(projectId: string) {
    return this.db.collection(CONFIG).doc(`${this.prefix}-${projectId}`);
  }

  async get(projectId: string): Promise<IdeaReview | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? IdeaReview.parse(data) : null;
  }

  async put(review: IdeaReview): Promise<void> {
    await this.doc(review.projectId).set(IdeaReview.parse(review));
  }
}
