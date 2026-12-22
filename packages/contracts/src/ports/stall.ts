import type { FoundStall, Stall } from "../entities/stall";

// ── StallStore ───────────────────────────────────────────────────────────────
// One record per stalled ticket (AI-987), kept current by the hourly stall check.

/** Open stalls one read returns per project (ADR-0028). */
export const STALL_OPEN_READ_MAX = 200;

export interface StallStore {
  /** The project's open stalls, at most `max` (capped at `STALL_OPEN_READ_MAX`). */
  listOpen(projectId: string, max?: number): Promise<Stall[]>;
  /**
   * Records one check's result: each found stall is open (a new one first seen `now`, a known one
   * keeps its first-seen time). Every other open stall closes at `now`, except those whose ticket
   * is in `unjudged` (the check stopped at a read cap before judging it): they stay as they were.
   */
  record(
    projectId: string,
    found: readonly FoundStall[],
    unjudged: readonly string[],
    now: string,
  ): Promise<void>;
}
