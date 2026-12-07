import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * What one pull request's checks did before it merged (AI-626, ADR-0229), for every PR of a
 * project's repos, whoever opened it: the dashboards' "CI green on first try" and review
 * blockers count merged PRs linked to a ticket from these records.
 */

/** Review failures one record keeps (ADR-0028), as `<check>@<sha>`. */
export const MAX_PR_REVIEW_FAILURES = 50;

export const StoredPrOutcome = z.object({
  projectId: Id,
  /** "owner/name". */
  repo: z.string().min(3).max(200),
  number: z.number().int().positive(),
  /** A required non-review check failed on any of its commits: not green on the first try. */
  ciFailed: z.boolean(),
  /** Review checks that failed, once per check and commit (`<check>@<sha>`). */
  reviewFailures: z.array(z.string().min(1).max(400)).max(MAX_PR_REVIEW_FAILURES),
  /** Set when it merged; null while open or closed unmerged. */
  mergedAt: Timestamp.nullable(),
  /** The ticket it was linked to when it merged (e.g. "AI-7"); null when none. */
  ticketKey: z.string().max(30).nullable(),
  updatedAt: Timestamp,
});
export type StoredPrOutcome = z.infer<typeof StoredPrOutcome>;
