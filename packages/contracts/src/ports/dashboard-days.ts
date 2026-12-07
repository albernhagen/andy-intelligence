import type { StoredRunDay } from "../entities/dashboard-days";

// ── DashboardDayStore ────────────────────────────────────────────────────────
// Each project's agent-task figures per UTC day (AI-624, ADR-0227): the dashboards read one
// small record per day instead of every ended task. Storage only: what a record holds and when
// it is rewritten live in @andy/domain. Derived data: every record can be rebuilt from the tasks.

export interface DashboardDayStore {
  /**
   * The project's records for these days (00:00 UTC each), in no promised order. A stored
   * record that no longer parses is left out (logged), so it reads as missing and is rebuilt.
   */
  list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]>;
  /**
   * Stores the record, atomically, unless the stored one was read later (`isStaleRunDay`): that
   * write is dropped. A stored `dirtyAt` later than the record's `readAt` is kept: the change
   * it marks may not be in the record. Returns whether it was written.
   */
  put(record: StoredRunDay): Promise<boolean>;
  /**
   * Sets the day's `dirtyAt` to `at` (one small write), also when it has no record yet: a
   * rebuild that read the day before `at` then keeps the mark when it stores its record.
   */
  markDirty(projectId: string, day: string, at: string): Promise<void>;
}
