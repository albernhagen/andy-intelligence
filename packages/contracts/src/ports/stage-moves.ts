import type { StoredStageMoves } from "../entities/stage-moves";

// ── StageMoveStore ───────────────────────────────────────────────────────────
// Each ticket's stage moves as last read from its history (AI-625, ADR-0228): the dashboards
// read one small record per changed ticket, by id, instead of each ticket's history. Storage
// only: when a record is still valid lives in @andy/domain. Derived data: rebuilt from history.

/** Records one `get` or `put` call handles (ADR-0028). */
export const MAX_STAGE_MOVE_BATCH = 2_000;

export interface StageMoveStore {
  /** The records of these tickets that exist, in no promised order; at most `MAX_STAGE_MOVE_BATCH` asked. */
  get(projectId: string, ticketIds: readonly string[]): Promise<StoredStageMoves[]>;
  /** Stores each record, replacing the ticket's; at most `MAX_STAGE_MOVE_BATCH`. */
  put(records: readonly StoredStageMoves[]): Promise<void>;
}
