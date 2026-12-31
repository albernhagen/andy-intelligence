import {
  REVIEW_BODY_MAX,
  REVIEW_MAIN_CHECKS,
  type CommitCheck,
  type ReviewDispatchVerdict,
  type ReviewerRole,
} from "@andy/contracts";

/**
 * AI-1433 (ADR-0715): the checks the control plane posts for the reviews it starts from the
 * default branch. While these reviews run beside the required ones they decide nothing, so a
 * failed one is `neutral` and says it would fail: a red check here would only repeat the required
 * review's or alarm for no reason.
 */

export const REVIEWERS: readonly ReviewerRole[] = ["security", "adversarial"];

const FOOT =
  "Runs from the default branch's own workflow, beside the required review. It decides nothing yet (ADR-0715).";

export function reviewRunning(role: ReviewerRole, detailsUrl: string): CommitCheck {
  return {
    name: REVIEW_MAIN_CHECKS[role],
    status: "in_progress",
    conclusion: null,
    title: "Reviewing this commit",
    summary: FOOT,
    detailsUrl,
  };
}

const TITLES: Record<ReviewDispatchVerdict, string> = {
  passed: "Would pass",
  failed: "Would fail: see the findings",
  skipped: "Skipped by design",
  not_reviewed: "Would fail: not reviewed",
};

/** A reviewer's result; `body` is the review's own text, already cleaned by the review script. */
export function reviewFinished(
  role: ReviewerRole,
  verdict: ReviewDispatchVerdict,
  body: string,
): CommitCheck {
  return {
    name: REVIEW_MAIN_CHECKS[role],
    status: "completed",
    conclusion: verdict === "passed" ? "success" : "neutral",
    title: TITLES[verdict],
    summary: `${FOOT}\n\n${body}`.slice(0, REVIEW_BODY_MAX),
    detailsUrl: null,
  };
}

/** A review that didn't start or was stopped, and why. */
export function reviewStopped(role: ReviewerRole, why: string): CommitCheck {
  return {
    name: REVIEW_MAIN_CHECKS[role],
    status: "completed",
    conclusion: "neutral",
    title: "Not reviewed",
    summary: `${why}\n\n${FOOT}`,
    detailsUrl: null,
  };
}
