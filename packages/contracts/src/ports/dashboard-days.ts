import type { StoredRunDay } from "../entities/dashboard-days";

// ── DashboardDayStore ────────────────────────────────────────────────────────
// Each project's agent-task figures per UTC day (AI-624, ADR-0227): the dashboards read one
// small record per day instead of every ended task. Storage only: what a record holds and when
// it is rewritten live in @andy/domain. Derived data: every record can be rebuilt from the tasks.

export interface DashboardDayStore {
  /** The project's records for these days (00:00 UTC each), in no promised order. */
  list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]>;
  /**
   * Stores the record, atomically, unless the stored one was read later (`isStaleRunDay`): that
   * write is dropped. Returns whether it was written.
   */
  put(record: StoredRunDay): Promise<boolean>;
}
