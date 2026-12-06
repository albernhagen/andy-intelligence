import type { SystemReviewRun } from "../entities/system-review";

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
