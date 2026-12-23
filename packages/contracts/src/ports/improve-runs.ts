import type { ImproveRun } from "../entities/improve-run";

// ── ImproveRunStore ──────────────────────────────────────────────────────────
// Improve runs (AI-1116, AI-1117, ADR-0513, ADR-0520): one record per project per week, keyed by
// the week's Monday. `create` is the week's one start: a second create for the same week writes
// nothing, so two passes can't both start a task. Storage only; the rules live in @andy/domain.
// Server-only.

export interface ImproveRunStore {
  /** The project's record for the week, or null. */
  get(projectId: string, week: string): Promise<ImproveRun | null>;
  /** AI-1119: the project's records, newest week first, at most `limit`. */
  list(projectId: string, limit: number): Promise<ImproveRun[]>;
  /** Stores a new week's record; false, and nothing written, when the week has one. Atomic. */
  create(run: ImproveRun): Promise<boolean>;
  /** Replaces the week's record; last write wins. */
  put(run: ImproveRun): Promise<void>;
}
