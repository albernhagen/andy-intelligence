import type { CodeHost, HeadCheck, PullRequest, ReviewerRole } from "@andy/contracts";
import { REVIEW_MARKERS } from "./review-comments";
import type { ReviewDispatches, ReviewedHead } from "./review-dispatch";

/**
 * Where a PR's review is read (AI-1518, ADR-0762). A PR reviewed from the default branch can write
 * any comment as the review workflows' login, so its review comes only from the control plane's
 * record (`ReviewDispatches`). Every other PR's comes from its review workflow's comment, as before.
 */
export type ReviewsFromMain = Pick<ReviewDispatches, "reviewedFromMain" | "reviewsOn">;

/** The review checks' names (`REVIEW_CHECKS`), by reviewer. */
const CHECKS: Record<ReviewerRole, string> = {
  security: "security-review",
  adversarial: "adversarial-review",
};

/** Andy's label that accepts a reviewer's findings (ADR-0026), by reviewer. */
const ACCEPTED: Record<ReviewerRole, string> = {
  security: "security-accepted",
  adversarial: "review-accepted",
};

/** The kept security review of a commit; `text` is null when it has none. */
export interface KeptReview {
  passed: boolean;
  text: string | null;
}

/** The kept security review; null when the PR's own workflows review it. */
export async function securityFromMain(
  reviews: ReviewsFromMain,
  head: ReviewedHead,
): Promise<KeptReview | null> {
  if (!(await reviews.reviewedFromMain(head))) return null;
  const found = (await reviews.reviewsOn(head))?.results.find((r) => r.role === "security");
  return { passed: found?.verdict === "passed", text: found?.text ?? null };
}

/** A head's failed reviews, and where their text is read. */
export interface HeadReviews {
  fromMain: boolean;
  /** The failed review checks, under the ordinary checks' names. */
  failed: HeadCheck[];
  /** One check's review text, at most `maxChars` characters; null when there is none. */
  read: (check: string, maxChars: number) => Promise<string | null>;
}

/**
 * The reviews a fix task answers on this head; null while a review from the default branch still
 * runs, so one fix sees every finding. `ownFailed`: the failed checks of the PR's own review
 * workflows, which count only when those review it. The PR's files are read only when one failed.
 * A review from the default branch whose findings Andy accepted by label needs no fix; the label
 * doesn't change the verdict the merge check reads.
 */
export async function headReviewsOf(
  host: Pick<CodeHost, "reviewComment">,
  reviews: ReviewsFromMain | null,
  head: ReviewedHead & { pr: Pick<PullRequest, "labels"> },
  ownFailed: HeadCheck[],
): Promise<HeadReviews | null> {
  const kept = (await reviews?.reviewsOn(head)) ?? null;
  if (kept?.status === "open") return null;
  const fromMain =
    kept !== null || (ownFailed.length > 0 && (await reviews?.reviewedFromMain(head)) === true);
  if (!fromMain) {
    const { repo, pr } = head;
    const read = async (check: string, maxChars: number) => {
      const marker = REVIEW_MARKERS[check];
      return marker ? host.reviewComment(repo, pr.number, marker, maxChars) : null;
    };
    return { fromMain, failed: ownFailed, read };
  }
  const results = kept?.results ?? [];
  const failed = results
    .filter((r) => r.verdict === "failed" && !head.pr.labels?.includes(ACCEPTED[r.role]))
    .map(({ role }): HeadCheck => ({
      name: CHECKS[role],
      status: "completed",
      conclusion: "failure",
      sourceId: null,
      completedAt: kept?.endedAt ?? null,
    }));
  // Its start is what says which commit it is and holds the findings that fail it.
  const read = (check: string, maxChars: number) =>
    Promise.resolve(
      results.find((r) => CHECKS[r.role] === check)?.text?.slice(0, maxChars) ?? null,
    );
  return { fromMain, failed, read };
}
