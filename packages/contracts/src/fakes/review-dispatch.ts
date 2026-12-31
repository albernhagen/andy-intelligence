import { PullReviews, ReviewDispatchState } from "../entities/review-dispatch";
import type { ReviewDispatchLedger } from "../ports/review-dispatch";

/** In-memory ReviewDispatchLedger: one state per project, updated synchronously (atomically). */
export class InMemoryReviewDispatchLedger implements ReviewDispatchLedger {
  private readonly states = new Map<string, ReviewDispatchState>();
  private readonly reviews = new Map<string, PullReviews>();

  async get(projectId: string): Promise<ReviewDispatchState | null> {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: ReviewDispatchState | null) => { state: ReviewDispatchState; result: T },
  ): Promise<T> {
    const current = this.states.get(projectId);
    const { state, result } = change(current ? structuredClone(current) : null);
    this.states.set(projectId, ReviewDispatchState.parse(state));
    return result;
  }

  async getReviews(projectId: string, repo: string, pullNumber: number): Promise<PullReviews> {
    return structuredClone(this.reviews.get(key(projectId, repo, pullNumber)) ?? []);
  }

  async putReviews(
    projectId: string,
    repo: string,
    pullNumber: number,
    reviews: PullReviews,
  ): Promise<void> {
    const parsed = PullReviews.parse(reviews);
    if (parsed.length === 0) this.reviews.delete(key(projectId, repo, pullNumber));
    else this.reviews.set(key(projectId, repo, pullNumber), parsed);
  }
}

const key = (projectId: string, repo: string, pullNumber: number) =>
  `${projectId}|${repo.toLowerCase()}|${pullNumber}`;
