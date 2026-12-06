import { z } from "zod";

// ── What an in-review PR waits on (read model) ───────────────────────────────
// AI-549: each Ready-for-review ticket's open PR, with the one thing it waits on now. A build
// agent's PR reads what the merge gate recorded on its agent task; a session's PR is judged on
// read, the same verdict as MCP `merge_pr`, cached and capped (ADR-0028).

/**
 * The one thing, most urgent first: a failure before a finding before running checks, and
 * Andy's merge only when nothing else holds the PR.
 */
export const PrWaitKind = z.enum([
  "checks_failed",
  "review_finding",
  "checks_running",
  "draft",
  "sync",
  "main_red",
  "your_merge",
  "merging",
  "session_merge",
  "unknown",
  "not_judged",
]);
export type PrWaitKind = z.infer<typeof PrWaitKind>;

export const PrWait = z.object({
  projectId: z.string(),
  ticketKey: z.string(),
  prNumber: z.number().int().positive(),
  prUrl: z.url(),
  kind: PrWaitKind,
  /** Plain words for the card and the status line: "checks running". */
  text: z.string().max(300),
  /** A build agent's PR the gate leaves for Andy: its merge card is in the inbox. */
  inInbox: z.boolean(),
  /** When a session PR was judged; null for an agent PR (the gate keeps its record current). */
  judgedAt: z.string().nullable(),
});
export type PrWait = z.infer<typeof PrWait>;

export const PrWaits = z.object({
  /** One per Ready-for-review ticket with an open PR, in board order. */
  waits: z.array(PrWait),
  /** More session PRs than one read judges (`PR_WAITS_JUDGED_MAX`): some say `not_judged`. */
  truncated: z.boolean(),
});
export type PrWaits = z.infer<typeof PrWaits>;
