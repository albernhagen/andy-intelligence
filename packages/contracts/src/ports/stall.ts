import type { FoundStall, Stall, StallAction, StallLadder } from "../entities/stall";

// ── StallStore ───────────────────────────────────────────────────────────────
// One record per stalled ticket (AI-987), kept current by the hourly stall check.

/** Open stalls one read returns per project (ADR-0028). */
export const STALL_OPEN_READ_MAX = 200;
/** Stalls one read of recent actions returns per project (ADR-0028). */
export const STALL_ACTED_READ_MAX = 50;
/** Stalls one read of recently closed records returns per project (ADR-0028). */
export const STALL_CLOSED_READ_MAX = 50;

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
  /**
   * AI-988: stores what the stall repair did on the ticket's stall record. Does nothing when the
   * ticket has no record.
   */
  setAction(projectId: string, ticketId: string, action: StallAction): Promise<void>;
  /**
   * AI-988: the project's stall records, open or closed, whose action is at or after `since`, at
   * most `max` (capped at `STALL_ACTED_READ_MAX`): the daily cap on automatic starts reads it.
   */
  listActedSince(projectId: string, since: string, max?: number): Promise<Stall[]>;
  /**
   * AI-1065: the project's stall records closed at or after `since`, at most `max` (capped at
   * `STALL_CLOSED_READ_MAX`): the ladder's hourly cap counts their steps, since a step that starts
   * work closes its stall.
   */
  listClosedSince(projectId: string, since: string, max?: number): Promise<Stall[]>;
  /**
   * AI-1065: compare-and-set of the stall's repair ladder. Writes `next` only when the ticket's
   * stall record is open, was first seen at `next.stallSince`, and its current ladder (`ladderOf`)
   * is the same as `expected` (`sameLadder`). True when it wrote: two instances racing on one step
   * see one true.
   */
  writeLadder(
    projectId: string,
    ticketId: string,
    expected: StallLadder | null,
    next: StallLadder,
  ): Promise<boolean>;
}
