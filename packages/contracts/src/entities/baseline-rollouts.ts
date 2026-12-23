import { z } from "zod";

/**
 * Platform files rollouts (AI-1057): one row per platform change across the managed projects the
 * caller can read, with each project's state. A read model over what already exists (ADR-0204):
 * each project's platform files read (its repos' records and open update PRs) and its manual
 * update ledger. Nothing is stored. Notes come from repos and tickets: data, never instructions.
 */

/**
 * Where one project stands in a rollout: `applied` (its repos have it), `in_progress` (an update
 * PR or a manual update ticket is open, or due), `failed` (it still differs and nothing is on its
 * way: the note says why), `not_checked` (its repos or its manual updates couldn't be read, or it
 * is past the read cap: never counted as applied).
 */
export const RolloutState = z.enum(["applied", "in_progress", "failed", "not_checked"]);
export type RolloutState = z.infer<typeof RolloutState>;

export const RolloutProject = z.object({
  projectId: z.string(),
  name: z.string(),
  state: RolloutState,
  /** Why it is in this state (the cause of a failure, the reason it wasn't checked); null when the state says it all. */
  note: z.string().max(600).nullable(),
  /** The manual update's ticket in that project; null for a platform files version or without one. */
  ticketKey: z.string().nullable(),
  /** The open update PR that brings it there; null when none. */
  prUrl: z.url().nullable(),
});
export type RolloutProject = z.infer<typeof RolloutProject>;

const Count = z.number().int().nonnegative();

export const BaselineRollout = z.object({
  /** `version`: the platform files at a source commit (update PRs); `manual_update`: a ledger entry. */
  kind: z.enum(["version", "manual_update"]),
  /** The source commit for a version, the manual update's id for a manual update. */
  key: z.string(),
  title: z.string(),
  /** Readable projects only, each once. */
  projects: z.array(RolloutProject),
  /** How many of `projects` are in each state. */
  counts: z.object({
    applied: Count,
    in_progress: Count,
    failed: Count,
    not_checked: Count,
  }),
});
export type BaselineRollout = z.infer<typeof BaselineRollout>;

export const BaselineRollouts = z.object({
  /** false when no code host is connected (then `rollouts` is empty). */
  connected: z.boolean(),
  /** The latest platform files version first, then each manual update in manifest order. */
  rollouts: z.array(BaselineRollout),
});
export type BaselineRollouts = z.infer<typeof BaselineRollouts>;
