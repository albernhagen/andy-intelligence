import type { StoredPrOutcome } from "../entities/pr-outcomes";

// ── PrOutcomeStore ───────────────────────────────────────────────────────────
// What each pull request's checks did before it merged (AI-626, ADR-0229). Storage only: which
// checks count lives in @andy/domain. Each write is idempotent, so a redelivered webhook can't
// count anything twice.

export interface PrOutcomeStore {
  /**
   * Records a failed check on the PR, creating its record: `ci` sets `ciFailed`; `review` adds
   * `<check>@<sha>` to `reviewFailures` once (at most `MAX_PR_REVIEW_FAILURES`).
   */
  noteFailure(
    projectId: string,
    repo: string,
    number: number,
    failure: { ci: boolean; review: string | null },
  ): Promise<void>;
  /** Records that the PR merged at `mergedAt`, linked to `ticketKey`, creating its record. */
  markMerged(
    projectId: string,
    repo: string,
    number: number,
    mergedAt: string,
    ticketKey: string | null,
  ): Promise<void>;
  /**
   * The project's PRs that merged between `from` and `to` (inclusive), reading at most `limit`
   * records of every project; `complete` is false when `limit` was reached.
   */
  listMergedBetween(
    projectId: string,
    from: string,
    to: string,
    limit: number,
  ): Promise<{ outcomes: StoredPrOutcome[]; complete: boolean }>;
  /**
   * AI-1064: the newest merged PRs of every project, newest merge first, reading at most `limit`
   * records; `complete` is false when `limit` was reached, so older merges went unread.
   */
  listLatestMerged(limit: number): Promise<{ outcomes: StoredPrOutcome[]; complete: boolean }>;
}
