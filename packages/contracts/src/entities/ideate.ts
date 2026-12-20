import { z } from "zod";

/**
 * What is left of Shape an idea (AI-114, AI-433), removed by AI-779: Plan this change (AI-774)
 * replaced it. `IDEATE_LIMITS` still caps the milestone interview's epics until that is removed
 * too (AI-959); `runIdeaFields` keeps older ideate runs readable.
 */

export const IDEATE_LIMITS = {
  idea: 4000,
  title: 100,
  /** The epic's outcome; equals `EPIC_OUTCOME_MAX` (drift test). */
  outcome: 300,
  body: 4000,
  criteria: 10,
  criterion: 500,
} as const;

/** Spread into `Run`. The default keeps older documents readable (no schema version bump). */
export const runIdeaFields = {
  /** A removed ideate agent task's idea (AI-134), kept so its run still reads; null otherwise. */
  idea: z.string().max(IDEATE_LIMITS.idea).nullable().default(null),
};
