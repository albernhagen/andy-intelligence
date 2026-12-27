import { IdeaReview } from "../entities/idea-review";
import type { IdeaReviewStore } from "../ports/idea-reviews";

/** In-memory IdeaReviewStore: one review per project. */
export class InMemoryIdeaReviewStore implements IdeaReviewStore {
  private readonly reviews = new Map<string, IdeaReview>();

  async get(projectId: string): Promise<IdeaReview | null> {
    const review = this.reviews.get(projectId);
    return review ? structuredClone(review) : null;
  }

  async put(review: IdeaReview): Promise<void> {
    this.reviews.set(review.projectId, IdeaReview.parse(structuredClone(review)));
  }
}
