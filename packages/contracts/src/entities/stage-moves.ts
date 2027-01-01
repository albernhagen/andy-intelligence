import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * One ticket's stage moves as last read from its history (AI-625, ADR-0228): what the dashboards
 * read instead of each ticket's history. Derived data: valid while the ticket's `updatedAt` is
 * the one it was read at (a stage move always changes the ticket), so it is never patched, only
 * replaced by a fresh read.
 */
export const StageMove = z.object({
  /** The `stage_changed` event's id. */
  id: Id,
  from: Stage.nullable(),
  to: Stage,
  at: Timestamp,
});
export type StageMove = z.infer<typeof StageMove>;

/** Moves one record keeps, the newest; a ticket moved more often than this is cut (ADR-0028). */
export const MAX_STORED_STAGE_MOVES = 500;

export const StoredStageMoves = z.object({
  projectId: Id,
  ticketId: Id,
  /** The ticket's `updatedAt` when its history was read. */
  ticketUpdatedAt: Timestamp,
  /** When the history was read. */
  readAt: Timestamp,
  /** Oldest first. */
  moves: z.array(StageMove).max(MAX_STORED_STAGE_MOVES),
  /**
   * AI-1184: when the ticket was flagged Needs-you (its `needsAttention` went from false to
   * true), oldest first, the newest kept. Absent on a record written before raises were read:
   * such a record is out of date, so the reader reads the ticket's history again.
   */
  raises: z.array(Timestamp).max(MAX_STORED_STAGE_MOVES).optional(),
});
export type StoredStageMoves = z.infer<typeof StoredStageMoves>;
