import {
  REVIEW_ACCEPTED_LABELS,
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

export function reviewRunning(role: ReviewerRole, detailsUrl: string | null): CommitCheck {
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

/** Joins the paragraphs of a check's text and cuts it to what a check holds. */
const summary = (...parts: string[]) =>
  parts.filter(Boolean).join("\n\n").slice(0, REVIEW_BODY_MAX);

/**
 * A reviewer's result; `body` is the review's own text, already cleaned by the review script.
 * `note` says what happened to a second review of the commit (AI-1519), with a link to its run.
 */
export function reviewFinished(
  role: ReviewerRole,
  verdict: ReviewDispatchVerdict,
  body: string,
  note: { text: string; detailsUrl?: string } = { text: "" },
): CommitCheck {
  return {
    name: REVIEW_MAIN_CHECKS[role],
    status: "completed",
    conclusion: CONCLUSIONS[verdict],
    title: TITLES[verdict],
    summary: summary(note.text, FOOT, body),
    detailsUrl: note.detailsUrl ?? null,
  };
}

/** AI-1519: the repo's owner accepted this reviewer's findings on this commit with its label. */
export function reviewAccepted(role: ReviewerRole, body: string): CommitCheck {
  const label = REVIEW_ACCEPTED_LABELS[role];
  return {
    name: REVIEW_MAIN_CHECKS[role],
    status: "completed",
    conclusion: "success",
    title: `Accepted with ${label}`,
    summary: summary(
      `The repo's owner added \`${label}\`, so this check passes on this commit whatever the review found. The PR still waits for the owner to merge it. Removing the label brings the review's own result back, and the next push removes the label.`,
      FOOT,
      body,
    ),
    detailsUrl: null,
  };
}

/** AI-1519: the adversarial review's leftover findings on this commit are now `tickets`. */
export function reviewMoved(tickets: readonly string[], body: string): CommitCheck {
  return {
    name: REVIEW_MAIN_CHECKS.adversarial,
    status: "completed",
    conclusion: "success",
    title: `Findings moved to ${tickets.join(", ")}`,
    summary: summary(
      `Only should-fix or question findings were left after the PR's review fix tasks, and each now has a ticket: ${tickets.join(", ")} (ADR-0481). The next push starts a new review.`,
      FOOT,
      body,
    ),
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
