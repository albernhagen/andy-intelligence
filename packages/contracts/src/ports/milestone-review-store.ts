import type { MilestoneReview } from "../entities/milestone-review";

// ── MilestoneReviewStore ─────────────────────────────────────────────────────
// Milestone reviews (AI-483, ADR-0200): one per milestone, keyed by its id. Storage only;
// `MilestoneReviewService` writes it, and the milestones-in-order dispatch rule reads `listOpen`.
// Kept apart from the milestone so the roadmap's milestone list never carries findings.

/** Reviews `listOpen` returns per project at most (ADR-0028); one per milestone fits. */
export const OPEN_REVIEWS_MAX = 50;

export interface MilestoneReviewStore {
  /** The milestone's review, or null. */
  get(projectId: string, milestoneId: string): Promise<MilestoneReview | null>;
  /**
   * Writes the review and returns it as stored. `ifUpdatedAt` null: only when the milestone has
   * none yet; a string: only when the stored one's `updatedAt` matches. Otherwise a
   * WorkTrackerError `conflict`, and nothing is written. Atomic.
   */
  put(review: MilestoneReview, ifUpdatedAt: string | null): Promise<MilestoneReview>;
  /** The project's reviews not marked done (running, waiting or failed); at most the cap. */
  listOpen(projectId: string): Promise<MilestoneReview[]>;
}
