import {
  REVIEW_BODY_MAX,
  REVIEW_MAIN_CHECKS,
  type CommitCheck,
  type ReviewDispatchVerdict,
  type ReviewerRole,
} from "@andy/contracts";

/**
 * AI-1433 (ADR-0715): the checks the control plane posts for the reviews it starts from the
 * default branch, which only a PR its own review workflows can't review gets (AI-1434). Not
 * required: a review with findings is red so that whoever works on the PR fixes them, and one that
 * gave no answer is `neutral`, since the PR then waits for Andy as it did before.
 */

export const REVIEWERS: readonly ReviewerRole[] = ["security", "adversarial"];

const FOOT =
  "This PR changes files the review jobs run, so the default branch's own workflow reviewed it (ADR-0715). A workflow edit that adds no access merges without Andy only when both of these reviews pass (ADR-0745).";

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

const CONCLUSIONS: Record<ReviewDispatchVerdict, "success" | "neutral" | "failure"> = {
  passed: "success",
  failed: "failure",
  skipped: "neutral",
  not_reviewed: "neutral",
};

const TITLES: Record<ReviewDispatchVerdict, string> = {
  passed: "Passed",
  failed: "Failed: see the findings",
  skipped: "Skipped by design",
  not_reviewed: "Not reviewed",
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
    conclusion: CONCLUSIONS[verdict],
    title: TITLES[verdict],
    summary: `${FOOT}\n\n${body}`.slice(0, REVIEW_BODY_MAX),
    detailsUrl: null,
  };
}

/**
 * AI-1518: the App's comment with a reviewer's result on `headSha`; one per reviewer, found again by
 * `marker`. The marker isn't the ordinary reviews' own, which nothing may take this comment for.
 */
export function reviewMainComment(
  role: ReviewerRole,
  headSha: string,
  body: string,
): { marker: string; text: string } {
  const marker = `<!-- ${REVIEW_MAIN_CHECKS[role]} -->`;
  const head = `Review of commit ${headSha}. The control plane keeps the result itself, so editing this comment changes nothing. ${FOOT}`;
  return { marker, text: `${marker}\n${head}\n\n${body}` };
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
