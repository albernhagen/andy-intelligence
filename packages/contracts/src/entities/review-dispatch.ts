import { z } from "zod";
import { MAX_DEFERRED_FINDINGS } from "./ci-fix";
import { RepoName } from "./code-host";
import { Timestamp } from "./common";
import { ReportedFindings, ReviewerRole } from "./config-proposals";

/**
 * PR reviews started from the default branch's own workflow (AI-1433, ADR-0715). The control
 * plane keeps one record per start and is the only source of the commit under review, the verdict
 * and the earlier review: nothing is read back from a PR comment, which a PR's own run can edit.
 * The App's comment with each review (AI-1518) is a copy for people.
 */

/** Records one project keeps; the oldest drop first. */
export const REVIEW_DISPATCHES_MAX = 200;
/** Largest review text kept per reviewer: it is also a check's summary. */
export const REVIEW_BODY_MAX = 60_000;

const CommitSha = z.string().regex(/^[0-9a-f]{40}$/);
const PullNumber = z.number().int().positive().max(999_999_999);

/**
 * What one reviewer said of the commit. `skipped`: not run by design (docs only). `not_reviewed`:
 * it should have run and gave no usable answer.
 */
export const ReviewDispatchVerdict = z.enum(["passed", "failed", "skipped", "not_reviewed"]);
export type ReviewDispatchVerdict = z.infer<typeof ReviewDispatchVerdict>;

/**
 * `open`: started, no result yet. `done`: a result came. `superseded`: the PR got a newer commit.
 * `not_started`: the code host refused the start, or the run gave no result in time; started again
 * while attempts are left. `lost`: given up.
 */
export const ReviewDispatchStatus = z.enum(["open", "done", "superseded", "lost", "not_started"]);
export type ReviewDispatchStatus = z.infer<typeof ReviewDispatchStatus>;

/** One start of the reviews on one commit of a PR. */
export const ReviewDispatch = z.object({
  id: z.uuid(),
  repo: RepoName,
  pullNumber: PullNumber,
  /** The commit under review, as the code host named it when the review started. */
  headSha: CommitSha,
  baseRef: z.string().min(1).max(255),
  /** 1 for the first start on this commit; a lost one is started again with the next number. */
  attempt: z.number().int().positive(),
  /** The workflow run started for it; null until the code host answered the start. */
  runId: z.string().min(1).max(20).nullable(),
  status: ReviewDispatchStatus,
  results: z.array(z.object({ role: ReviewerRole, verdict: ReviewDispatchVerdict })).max(2),
  /**
   * AI-1519: the reviewers a second review of the same commit runs, after a description edit.
   * Absent: both, a commit's first review. `results` keeps the first review's verdict for the rest.
   */
  reviewers: z.array(ReviewerRole).min(1).max(2).optional(),
  createdAt: Timestamp,
  endedAt: Timestamp.nullable(),
});
export type ReviewDispatch = z.infer<typeof ReviewDispatch>;

/**
 * AI-1519: what lets one commit of a PR pass a review's check without that verdict. Kept apart
 * from the verdicts, which it never changes, and never read back from a label or a comment.
 */
export const ReviewOverride = z.object({
  repo: RepoName,
  pullNumber: PullNumber,
  headSha: CommitSha,
  /**
   * The newest change of each reviewer's accepted label on this commit. A removal is kept too, so
   * an older delivery that arrives later can't accept again.
   */
  labels: z
    .array(z.object({ role: ReviewerRole, accepted: z.boolean(), at: Timestamp }))
    .max(ReviewerRole.options.length),
  /** The tickets the adversarial review's leftover findings moved to; null when none moved. */
  moved: z
    .object({
      tickets: z.array(z.string().min(1).max(32)).min(1).max(MAX_DEFERRED_FINDINGS),
      at: Timestamp,
    })
    .nullable(),
});
export type ReviewOverride = z.infer<typeof ReviewOverride>;

/** PRs a project keeps marked as reviewed from the default branch; the oldest drop out. */
export const PULLS_FROM_MAIN_MAX = 1000;

export const ReviewDispatchState = z.object({
  /** Oldest first. */
  dispatches: z.array(ReviewDispatch).max(REVIEW_DISPATCHES_MAX),
  /** Oldest first; absent before the first one. */
  overrides: z.array(ReviewOverride).max(REVIEW_DISPATCHES_MAX).optional(),
  /**
   * AI-1518 (ADR-0762): PRs seen changing a file the review jobs run, oldest first, also when no
   * review was started (a draft, or over a cap). Absent in records written before it.
   */
  pullsFromMain: z
    .array(z.object({ repo: RepoName, pullNumber: PullNumber }))
    .max(PULLS_FROM_MAIN_MAX)
    .optional(),
});
export type ReviewDispatchState = z.infer<typeof ReviewDispatchState>;

/** A reviewer's newest completed review of a PR: what the next review continues from. */
export const PullReview = z.object({
  role: ReviewerRole,
  headSha: CommitSha,
  body: z.string().max(REVIEW_BODY_MAX),
});
export type PullReview = z.infer<typeof PullReview>;

/** At most one review per reviewer. */
export const PullReviews = z.array(PullReview).max(2);
export type PullReviews = z.infer<typeof PullReviews>;

/** `GET /review/dispatch/<id>`: what the started run may know about its own record. */
export const ReviewDispatchView = z.object({
  repo: RepoName,
  pullNumber: PullNumber,
  headSha: CommitSha,
  baseRef: z.string(),
  previous: PullReviews,
  /** AI-1519: the only reviewers to run; absent: both. */
  reviewers: z.array(ReviewerRole).min(1).max(2).optional(),
});
export type ReviewDispatchView = z.infer<typeof ReviewDispatchView>;

/** `POST /review/dispatch/<id>`: both reviewers' results, in one post. */
export const ReviewDispatchReport = z.strictObject({
  headSha: CommitSha,
  results: z
    .array(
      z.strictObject({
        role: ReviewerRole,
        verdict: ReviewDispatchVerdict,
        body: z.string().min(1).max(REVIEW_BODY_MAX),
        /** AI-1518: a completed review's findings; absent: the recorded ones stay as they are. */
        findings: ReportedFindings.optional(),
      }),
    )
    .length(2)
    .refine((r) => new Set(r.map((x) => x.role)).size === r.length, {
      message: "one result per reviewer",
    }),
});
export type ReviewDispatchReport = z.infer<typeof ReviewDispatchReport>;
