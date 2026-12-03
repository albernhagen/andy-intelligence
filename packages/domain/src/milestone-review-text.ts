import { MILESTONE_REVIEW_STARTS_MAX, type Milestone, type MilestoneReview } from "@andy/contracts";

/** Milestone reviews' lines for Andy (AI-483, ADR-0200): starts left, refusals, Needs-you. */

/** Starts left of the cap. */
export function startsLeft(review: Pick<MilestoneReview, "starts"> | null): number {
  return Math.max(0, MILESTONE_REVIEW_STARTS_MAX - (review?.starts ?? 0));
}

/** Why a start is refused now, or null: not approved, a task in flight, or the cap used up. */
export function startRefusal(
  milestone: Pick<Milestone, "name" | "status">,
  review: Pick<MilestoneReview, "status" | "starts"> | null,
): string | null {
  if (milestone.status !== "approved") {
    return `milestone ${milestone.name} isn't approved: approve it first`;
  }
  if (review?.status === "running") return "a review of this milestone is running";
  if (startsLeft(review) === 0) {
    return `no review starts left: each milestone gets at most ${MILESTONE_REVIEW_STARTS_MAX}`;
  }
  return null;
}

/** Needs-you's one line for a waiting review (AI-473): why it is here, and what to do. */
export function waitingReason(
  review: Pick<MilestoneReview, "status" | "error" | "starts">,
  open: number,
  severe: number,
  inOrder: boolean,
): string {
  const holds = inOrder ? " The next milestone waits until then." : "";
  if (review.status === "failed") {
    const left = startsLeft(review);
    const again = left > 0 ? `Start it again (${left} left) or mark it done.` : "Mark it done.";
    return `${review.error ?? "The review failed."} ${again}${holds}`;
  }
  if (open === 0) return `Every finding is decided: mark the review done.${holds}`;
  const high = severe > 0 ? ` (${severe} high or critical)` : "";
  return `${open} finding(s)${high} to decide: turn each into a ticket or dismiss it, then mark the review done.${holds}`;
}
