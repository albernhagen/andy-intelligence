import type { AutopilotLogState } from "../entities/autopilot";

// ── AutopilotLog ─────────────────────────────────────────────────────────────
// What Autopilot did per project (AI-717, ADR-0247), so the daily cap, Undo and "don't redo an
// undone choice" hold across instances and restarts. One record per project, like `CatchUpLedger`.

export interface AutopilotLog {
  /** The project's stored log; null before its first write. */
  get(projectId: string): Promise<AutopilotLogState | null>;
  /**
   * Reads the project's log, applies `change` and writes the log it returns, in one atomic step.
   * `change` may run more than once, so it must be pure. Returns `change`'s result.
   */
  update<T>(
    projectId: string,
    change: (state: AutopilotLogState | null) => { state: AutopilotLogState; result: T },
  ): Promise<T>;
}
