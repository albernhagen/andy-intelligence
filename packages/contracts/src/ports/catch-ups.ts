import type { CatchUpState } from "../entities/catch-ups";

// ── CatchUpLedger ────────────────────────────────────────────────────────────
// Catch-up tickets opened per project (AI-522), so dedupe and the daily cap hold across
// instances and restarts. One record per project, like `DependencyBumpLedger`.

export interface CatchUpLedger {
  /** The project's stored state; null before its first write. */
  get(projectId: string): Promise<CatchUpState | null>;
  /**
   * Reads the project's state, applies `change` and writes the state it returns, in one atomic
   * step. `change` may run more than once, so it must be pure. Returns `change`'s result.
   */
  update<T>(
    projectId: string,
    change: (state: CatchUpState | null) => { state: CatchUpState; result: T },
  ): Promise<T>;
}
