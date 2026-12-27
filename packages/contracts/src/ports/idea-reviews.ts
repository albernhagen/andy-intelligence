import type { IdeaReview } from "../entities/idea-review";

// ── IdeaReviewStore ──────────────────────────────────────────────────────────
// A project's latest ideas review (AI-1292, ADR-0618): one record per project, replaced by the
// next review. Recommendations only; nothing here moves a ticket.

export interface IdeaReviewStore {
  /** The project's latest review; null before its first. */
  get(projectId: string): Promise<IdeaReview | null>;
  /** Replaces the project's review with `review`. */
  put(review: IdeaReview): Promise<void>;
}
