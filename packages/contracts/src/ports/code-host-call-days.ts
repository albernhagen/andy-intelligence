import type { CodeHostCallDay } from "../entities/code-host-call-days";

// ── CodeHostCallDayStore ─────────────────────────────────────────────────────
// Code host calls per project and UTC day (AI-1060): what the Insights usage panel reads.
// Storage only: the call meter (apps/api) decides when it adds and what it counts.

export interface CodeHostCallDayStore {
  /**
   * Adds each entry's `calls` to its project and day's record, creating it at zero first.
   * One write per entry; concurrent adds all count. Throws when the write fails: the caller
   * keeps the counts and adds them again later.
   */
  add(counts: readonly CodeHostCallDay[]): Promise<void>;
  /**
   * The project's records for these days (00:00 UTC each; `null`: the platform's), in no
   * promised order. A day with no record is left out.
   */
  list(projectId: string | null, days: readonly string[]): Promise<CodeHostCallDay[]>;
}
