import type { PullReviews, ReviewDispatchState } from "../entities/review-dispatch";

// ── ReviewDispatchLedger ─────────────────────────────────────────────────────
// PR reviews started from the default branch (AI-1433): one record per project, so the caps, one
// start per commit and "a newer commit ends the older review" hold across instances, plus each
// PR's newest completed reviews and each commit's, kept apart because their text is large.

/** Whose review texts: a PR's, by its number, or a commit's, by its sha (AI-1520). */
export type ReviewTextsOf = number | string;

export interface ReviewDispatchLedger {
  /** The project's stored state; null before its first write. */
  get(projectId: string): Promise<ReviewDispatchState | null>;
  /**
   * Reads the project's state, applies `change` and writes the state it returns, in one atomic
   * step. `change` may run more than once, so it must be pure. Returns `change`'s result.
   */
  update<T>(
    projectId: string,
    change: (state: ReviewDispatchState | null) => { state: ReviewDispatchState; result: T },
  ): Promise<T>;
  /** The newest completed review per reviewer; empty when none. Repo names ignore case. */
  getReviews(projectId: string, repo: string, of: ReviewTextsOf): Promise<PullReviews>;
  /** Replaces them; an empty list deletes them. */
  putReviews(
    projectId: string,
    repo: string,
    of: ReviewTextsOf,
    reviews: PullReviews,
  ): Promise<void>;
}
