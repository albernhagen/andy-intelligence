import {
  REVIEW_ACCEPTED_LABELS,
  REVIEW_BODY_MAX,
  REVIEW_MAIN_CHECKS,
  REVIEW_REQUIRED_CHECKS,
  type CommitCheck,
  type ReviewCheckReason,
  type ReviewDispatchVerdict,
  type ReviewerRole,
} from "@andy/contracts";

/**
 * AI-1433 (ADR-0715): the checks the control plane posts for the reviews it starts from the
 * default branch. Each builder takes `required` (AI-1520, ADR-0784), which says the repo's branch
 * rules name the App as the source of both review checks.
 *
 * Not required: only a PR its own review workflows can't review gets one (AI-1434). A review with
 * findings is red so that whoever works on the PR fixes them, and one that gave no answer is
 * `neutral`, since the PR then waits for Andy as it did before.
 *
 * Required: under the names the rules ask for, and never `neutral`, which the code host counts as a
 * pass. No answer fails; a skip by design passes.
 */

export const REVIEWERS: readonly ReviewerRole[] = ["security", "adversarial"];

/** The check's name for a reviewer. */
export const reviewCheckName = (role: ReviewerRole, required: boolean) =>
  (required ? REVIEW_REQUIRED_CHECKS : REVIEW_MAIN_CHECKS)[role];

const REQUIRED_FOOT =
  "This repo's branch rules take this check from the control plane, so the default branch's own workflow reviews every PR (ADR-0784).";
const OWN_FOOT =
  "This PR changes files the review jobs run, so the default branch's own workflow reviewed it (ADR-0715). A workflow edit that adds no access merges without Andy only when both of these reviews pass (ADR-0745).";
const foot = (required: boolean) => (required ? REQUIRED_FOOT : OWN_FOOT);

export function reviewRunning(
  role: ReviewerRole,
  required: boolean,
  detailsUrl: string | null,
): CommitCheck {
  return {
    name: reviewCheckName(role, required),
    status: "in_progress",
    conclusion: null,
    title: "Reviewing this commit",
    summary: foot(required),
    detailsUrl,
  };
}

type Conclusions = Record<ReviewDispatchVerdict, "success" | "neutral" | "failure">;
const CONCLUSIONS: Conclusions = {
  passed: "success",
  failed: "failure",
  skipped: "neutral",
  not_reviewed: "neutral",
};
const REQUIRED_CONCLUSIONS: Conclusions = {
  passed: "success",
  failed: "failure",
  skipped: "success",
  not_reviewed: "failure",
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
  required: boolean,
  verdict: ReviewDispatchVerdict,
  body: string,
  note: { text: string; detailsUrl?: string; reason?: ReviewCheckReason } = { text: "" },
): CommitCheck {
  return {
    name: reviewCheckName(role, required),
    status: "completed",
    conclusion: (required ? REQUIRED_CONCLUSIONS : CONCLUSIONS)[verdict],
    title: TITLES[verdict],
    summary: summary(note.text, foot(required), body),
    detailsUrl: note.detailsUrl ?? null,
    ...(note.reason ? { reason: note.reason } : {}),
  };
}

/** AI-1519: the repo's owner accepted this reviewer's findings on this commit with its label. */
export function reviewAccepted(role: ReviewerRole, required: boolean, body: string): CommitCheck {
  const label = REVIEW_ACCEPTED_LABELS[role];
  return {
    name: reviewCheckName(role, required),
    status: "completed",
    conclusion: "success",
    title: `Accepted with ${label}`,
    summary: summary(
      `The repo's owner added \`${label}\`, so this check passes on this commit whatever the review found. The PR still waits for the owner to merge it. Removing the label brings the review's own result back, and the next push removes the label.`,
      foot(required),
      body,
    ),
    detailsUrl: null,
    reason: "accepted",
  };
}

/** AI-1519: the adversarial review's leftover findings on this commit are now `tickets`. */
export function reviewMoved(
  tickets: readonly string[],
  required: boolean,
  body: string,
): CommitCheck {
  return {
    name: reviewCheckName("adversarial", required),
    status: "completed",
    conclusion: "success",
    title: `Findings moved to ${tickets.join(", ")}`,
    summary: summary(
      `Only should-fix or question findings were left after the PR's review fix tasks, and each now has a ticket: ${tickets.join(", ")} (ADR-0481). The next push starts a new review.`,
      foot(required),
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
  required: boolean,
  headSha: string,
  body: string,
): { marker: string; text: string } {
  const marker = `<!-- ${REVIEW_MAIN_CHECKS[role]} -->`;
  const head = `Review of commit ${headSha}. The control plane keeps the result itself, so editing this comment changes nothing. ${foot(required)}`;
  return { marker, text: `${marker}\n${head}\n\n${body}` };
}

/** A review that didn't start or was stopped, and why. */
export function reviewStopped(
  role: ReviewerRole,
  required: boolean,
  why: string,
  reason?: ReviewCheckReason,
): CommitCheck {
  return {
    name: reviewCheckName(role, required),
    status: "completed",
    conclusion: required ? "failure" : "neutral",
    title: "Not reviewed",
    summary: `${why}\n\n${foot(required)}`,
    detailsUrl: null,
    ...(reason ? { reason } : {}),
  };
}

/** AI-1520: a PR no review looks at by design, and why its required checks pass. */
export function reviewExempt(
  role: ReviewerRole,
  required: boolean,
  title: string,
  why: string,
  reason?: ReviewCheckReason,
): CommitCheck {
  return {
    name: reviewCheckName(role, required),
    status: "completed",
    conclusion: required ? "success" : "neutral",
    title,
    summary: `${why}\n\n${foot(required)}`,
    detailsUrl: null,
    ...(reason ? { reason } : {}),
  };
}
