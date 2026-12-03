import { MilestoneReview } from "../entities/milestone-review";
import { WorkTrackerError } from "../ports";
import { OPEN_REVIEWS_MAX, type MilestoneReviewStore } from "../ports/milestone-review-store";

const key = (projectId: string, milestoneId: string) => `${projectId}\u0000${milestoneId}`;

/** In-memory MilestoneReviewStore: synchronous updates, so atomic within one process. */
export class InMemoryMilestoneReviewStore implements MilestoneReviewStore {
  private readonly rows = new Map<string, MilestoneReview>();

  async get(projectId: string, milestoneId: string): Promise<MilestoneReview | null> {
    const r = this.rows.get(key(projectId, milestoneId));
    return r ? structuredClone(r) : null;
  }

  async put(review: MilestoneReview, ifUpdatedAt: string | null): Promise<MilestoneReview> {
    const r = MilestoneReview.parse(review);
    const k = key(r.projectId, r.milestoneId);
    if ((this.rows.get(k)?.updatedAt ?? null) !== ifUpdatedAt) {
      throw new WorkTrackerError(
        "conflict",
        `milestone ${r.milestoneId}'s review changed since it was read`,
      );
    }
    this.rows.set(k, r);
    return structuredClone(r);
  }

  async listOpen(projectId: string): Promise<MilestoneReview[]> {
    return [...this.rows.values()]
      .filter((r) => r.projectId === projectId && r.status !== "done")
      .slice(0, OPEN_REVIEWS_MAX)
      .map((r) => structuredClone(r));
  }
}
