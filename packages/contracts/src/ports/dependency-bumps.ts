import type { DependencyBumpState } from "../entities/dependency-bumps";

// ── DependencyBumpLedger ─────────────────────────────────────────────────────
// Security bumps started per project (AI-518), so dedupe and the daily cap hold across
// instances and restarts. One record per project, like `SpendNoticeLedger`.

export interface DependencyBumpLedger {
  /** The project's stored state; null before its first write. */
  get(projectId: string): Promise<DependencyBumpState | null>;
  /**
   * Reads the project's state, applies `change` and writes the state it returns, in one atomic
   * step. `change` may run more than once, so it must be pure. Returns `change`'s result.
   */
  update<T>(
    projectId: string,
    change: (state: DependencyBumpState | null) => { state: DependencyBumpState; result: T },
  ): Promise<T>;
}
