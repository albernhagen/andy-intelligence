import { z } from "zod";

/**
 * Blockers that stop all work (AI-901, ADR-0299): a halting problem with no ticket or merge row
 * of its own, pinned first in Needs-you under "Blocking all work", in the web header's banner,
 * first in the daily digest and emailed at once. Halting tickets and merges stay ticket and merge
 * rows; their group is `critical` (`HALTING_CAUSES` in `@andy/domain` lists every cause).
 */
export const CriticalBlockerCause = z.enum([
  /** A repo's default branch is red past the hold cap: every merge into it is held. */
  "main_red",
  /** Subscription quota at the pause level: auto-build starts no agent task anywhere. */
  "quota_paused",
  /**
   * AI-917: GitHub's API limit for the App is used up: no GitHub call (starts, merges, PR reads)
   * works until it resets; starts queue and run after it.
   */
  "github_limited",
]);
export type CriticalBlockerCause = z.infer<typeof CriticalBlockerCause>;

export const CriticalBlocker = z.object({
  /** Stable while the blocker lasts, e.g. `main_red:owner/repo`: the email sends once per id. */
  id: z.string().min(1).max(200),
  cause: CriticalBlockerCause,
  /** Null for a blocker of every project (quota). */
  projectId: z.string().nullable(),
  /** What is blocked, one line. */
  title: z.string(),
  /** Why it stops all work, from `HALTING_CAUSES`. */
  why: z.string(),
  /** The facts: failing checks, PRs waiting, when the window resets. */
  detail: z.string().nullable(),
  /** Where Andy settles it: a web path (`/…`) or an https URL on the code host. */
  href: z.string().refine((h) => h.startsWith("/") || h.startsWith("https://"), {
    message: "a web path or an https URL",
  }),
  linkLabel: z.string(),
  /** When it began; null when not known. */
  since: z.string().nullable(),
});
export type CriticalBlocker = z.infer<typeof CriticalBlocker>;
