import type { TaskEvalCandidate, TaskEvalRun } from "../entities/task-evals";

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
  /** AI-944: the recorded case, or null. */
  getCandidate(id: string): Promise<TaskEvalCandidate | null>;
  /** AI-944: writes the case, replacing any with its id; returns it as stored. */
  putCandidate(candidate: TaskEvalCandidate): Promise<TaskEvalCandidate>;
  /** AI-944: the newest cases by `createdAt`, every project, at most `limit` (capped at `casesListed`). */
  listCandidates(limit: number): Promise<TaskEvalCandidate[]>;
  /** AI-944: one project's `active` cases, oldest first, at most `activeCaseReads`. */
  listActiveCandidates(projectId: string): Promise<TaskEvalCandidate[]>;
  /**
   * AI-944: one project's waiting (`candidate`) cases whose `stateReason` equals `stateReason`
   * (`null`: kept ones waiting for Autopilot), least recently updated first, at most
   * `activeCaseReads`. A re-check updates a case, so it moves to the back. Filtering by reason
   * keeps the cases waiting only for Autopilot, which pile up while it is off, out of the
   * unread ones' cap.
   */
  listWaitingCandidates(
    projectId: string,
    stateReason: string | null,
  ): Promise<TaskEvalCandidate[]>;
}
