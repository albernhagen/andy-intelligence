import { z } from "zod";

// ── What each ticket of an epic waits on, for the board (read model) ─────────
// AI-861: the board's cards show the same `wait` and `queue` MCP `status` returns for an epic's
// children (AI-860), for every epic of the project in one read.

/**
 * Why a Ready ticket doesn't start: `blocker` (a `blockedBy` ticket isn't Done), `lease` (another
 * ticket holds a file lease on what it touches), `cap` (its epic has its builds at once running).
 */
export const EpicCardWaitReason = z.enum(["blocker", "lease", "cap"]);
export type EpicCardWaitReason = z.infer<typeof EpicCardWaitReason>;

export const EpicCardWait = z.object({
  ticketKey: z.string().min(1).max(40),
  /**
   * Set for a Ready ticket that waits. `reason` null: the wait couldn't be read (the card says
   * `unknown`); `by`: the ticket that blocks it, holds the lease, or is building, null when unnamed.
   */
  wait: z
    .object({
      reason: EpicCardWaitReason.nullable(),
      by: z.string().min(1).max(100).nullable(),
    })
    .nullable(),
  /** Its PR's place among this project's PRs in the repo's merge queue; 1 merges first. */
  queue: z
    .object({
      position: z.number().int().positive(),
      of: z.number().int().positive(),
    })
    .nullable(),
});
export type EpicCardWait = z.infer<typeof EpicCardWait>;

export const EpicCardWaits = z.object({
  /** One per ticket of an epic that waits or is queued to merge; other tickets are left out. */
  waits: z.array(EpicCardWait),
});
export type EpicCardWaits = z.infer<typeof EpicCardWaits>;
