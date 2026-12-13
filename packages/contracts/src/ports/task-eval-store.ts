import type { TaskEvalRun } from "../entities/task-evals";

// ── TaskEvalStore ────────────────────────────────────────────────────────────
// Task eval runs (AI-700, ADR-0245): platform-wide, keyed by the run's id. Storage only;
// `TaskEvalService` writes it, one case at a time, each write checked against the last read.

export interface TaskEvalStore {
  /** The run, or null. */
  get(id: string): Promise<TaskEvalRun | null>;
  /**
   * Writes the run and returns it as stored. `ifUpdatedAt` null: only when no run has that id;
   * a string: only when the stored one's `updatedAt` matches. Otherwise a WorkTrackerError
   * `conflict`, and nothing is written. Atomic.
   */
  put(run: TaskEvalRun, ifUpdatedAt: string | null): Promise<TaskEvalRun>;
  /** The newest runs by `createdAt`, at most `limit` (capped at TASK_EVAL_LIMITS.listed). */
  listRecent(limit: number): Promise<TaskEvalRun[]>;
}
