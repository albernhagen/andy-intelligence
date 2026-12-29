import type { AlertTicketState } from "../entities/alert-tickets";

// ── AlertTicketLedger ────────────────────────────────────────────────────────
// Tickets opened from production alerts per project (AI-1347), so one open ticket per policy
// and the daily cap hold across instances and restarts. One record per project, like
// `CatchUpLedger`.

export interface AlertTicketLedger {
  /** The project's stored state; null before its first write. */
  get(projectId: string): Promise<AlertTicketState | null>;
  /**
   * Reads the project's state, applies `change` and writes the state it returns, in one atomic
   * step. `change` may run more than once, so it must be pure. Returns `change`'s result.
   */
  update<T>(
    projectId: string,
    change: (state: AlertTicketState | null) => { state: AlertTicketState; result: T },
  ): Promise<T>;
}
