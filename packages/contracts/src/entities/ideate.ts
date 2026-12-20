import { z } from "zod";

/**
 * What is left of Shape an idea (AI-114, AI-433), removed by AI-779: Plan this change (AI-774)
 * replaced it. `runIdeaFields` keeps older ideate runs readable.
 */

/** Longest idea an ideate run stored. */
export const IDEA_MAX = 4000;

/** Spread into `Run`. The default keeps older documents readable (no schema version bump). */
export const runIdeaFields = {
  /** A removed ideate agent task's idea (AI-134), kept so its run still reads; null otherwise. */
  idea: z.string().max(IDEA_MAX).nullable().default(null),
};
