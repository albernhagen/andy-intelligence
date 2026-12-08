import type { SystemReviewRun, SystemReviewSummary } from "../entities/system-review";

// ── SystemReviewStore ────────────────────────────────────────────────────────
// System review record (AI-583, ADR-0218): one row per review run, per project, keyed by the
// run's id. Storage only; `SystemReviewService` writes it from each review's source.

export interface SystemReviewStore {
  /** The run, or null. */
  get(projectId: string, id: string): Promise<SystemReviewRun | null>;
  /**
   * Writes the run and returns what is stored. When a stored run with the same id has a newer
   * `sourceVersion`, nothing is written and the stored one is returned (a late, stale re-record
   * never undoes a decision). Atomic.
   */
  put(run: SystemReviewRun): Promise<SystemReviewRun>;
  /**
   * Reads the run and writes what `apply` returns, atomically (AI-584: Andy's finding decisions).
   * `apply` returning null writes nothing. Returns what is stored after. `apply` may run more than
   * once (a retried transaction), so it must not have side effects.
   */
  update(
    projectId: string,
    id: string,
    apply: (run: SystemReviewRun | null) => SystemReviewRun | null,
  ): Promise<SystemReviewRun | null>;
  /** The project's runs, newest `ranAt` first, at most `limit` (capped at SYSTEM_REVIEW_LIST_MAX). */
  list(projectId: string, limit: number): Promise<SystemReviewRun[]>;
}

// ── SystemReviewSummaryStore ─────────────────────────────────────────────────
// Weekly "state of the system" summaries (AI-593, ADR-0230): one row per project and week,
// keyed by the week's Monday. Storage only; `SystemReviewSummaryService` writes it.

/** Summaries `SystemReviewSummaryStore.list` returns at most. */
export const SYSTEM_REVIEW_SUMMARY_LIST_MAX = 30;

export interface SystemReviewSummaryStore {
  get(projectId: string, week: string): Promise<SystemReviewSummary | null>;
  /**
   * Reads the week's row and writes what `apply` returns, atomically (the pass's claim and its
   * outcome). `apply` returning null writes nothing; it may run more than once (a retried
   * transaction), so it must not have side effects. Returns what is stored after.
   */
  update(
    projectId: string,
    week: string,
    apply: (summary: SystemReviewSummary | null) => SystemReviewSummary | null,
  ): Promise<SystemReviewSummary | null>;
  /** The project's rows, newest week first, any status, at most `limit` (capped at the max). */
  list(projectId: string, limit: number): Promise<SystemReviewSummary[]>;
}
