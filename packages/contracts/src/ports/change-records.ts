import type { ChangeRecord } from "../entities/change-records";

// ── ChangeRecordStore ────────────────────────────────────────────────────────
// Change records (AI-941, ADR-0507): one per merged improvement, with its signal's numbers before
// the merge and, once the after window closes, after it and a verdict. Kept under the project the
// source lives in (`sourceProjectId`). Storage only: the rule and the reads live in @andy/domain.
// Server-only.

export interface ChangeRecordStore {
  /** Stores a new record; false, and nothing written, when one with its id exists. Atomic. */
  create(record: ChangeRecord): Promise<boolean>;
  get(sourceProjectId: string, id: string): Promise<ChangeRecord | null>;
  /** Replaces a stored record (the verdict pass's write); last write wins. */
  put(record: ChangeRecord): Promise<void>;
  /**
   * The project's undecided records whose `dueAt` is at or before `at`, earliest first, at most
   * `limit`.
   */
  listDue(sourceProjectId: string, at: string, limit: number): Promise<ChangeRecord[]>;
  /** The project's records, newest merge first, at most `limit` (capped at CHANGE_RECORD_LIMITS.listed). */
  listForSource(sourceProjectId: string, limit: number): Promise<ChangeRecord[]>;
}
