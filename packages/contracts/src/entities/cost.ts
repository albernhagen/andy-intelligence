import { z } from "zod";
import { Id, Timestamp } from "./common";

/** What a run consumed, from its report (AI-67: Cost per run). */
export const RunUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative().nullable(),
  wallMs: z.number().int().nonnegative().nullable(),
});
export type RunUsage = z.infer<typeof RunUsage>;

/** Percentage points of each subscription window; null when no comparable readings exist. */
export const QuotaDelta = z.object({
  "5h": z.number().nonnegative().nullable(),
  weekly: z.number().nonnegative().nullable(),
});
export type QuotaDelta = z.infer<typeof QuotaDelta>;

/** Spread into `Run`. Defaults keep older documents readable (no schema version bump). */
export const RunCostFields = {
  /** Null when the report carried no usage: the run's cost is unknown. */
  usage: RunUsage.nullable().default(null),
  quotaDelta: QuotaDelta.nullable().default(null),
};

/**
 * Sums over finished agent tasks (AI-455). Paid is real money, from pay-per-use providers;
 * subscription is what the usage would have cost at API prices, never money spent. A task with
 * an unknown cost adds to neither; see `unknownRuns`.
 */
export const CostTotals = z.object({
  paidCostUsd: z.number().nonnegative(),
  subscriptionCostUsd: z.number().nonnegative(),
  /** Prompt tokens: input plus cache read and cache write. Tasks with no usage add nothing. */
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  completedRuns: z.number().int().nonnegative(),
  unknownRuns: z.number().int().nonnegative(),
});
export type CostTotals = z.infer<typeof CostTotals>;

export const NO_COST: CostTotals = {
  paidCostUsd: 0,
  subscriptionCostUsd: 0,
  tokensIn: 0,
  tokensOut: 0,
  completedRuns: 0,
  unknownRuns: 0,
};

/** Totals over a ticket's finished runs. Active runs are not counted yet. */
export const TicketCost = CostTotals.extend({
  /** Paid plus subscription. Runs with an unknown cost add nothing here; see `unknownRuns`. */
  estimatedCostUsd: z.number().nonnegative(),
  quotaDelta: QuotaDelta,
});
export type TicketCost = z.infer<typeof TicketCost>;

/**
 * One ticket's totals as stored (ADR-0183), so roll-ups read one small record per ticket
 * instead of every agent task. Rewritten from the ticket's tasks each time one ends.
 */
export const StoredTicketCost = CostTotals.extend({
  projectId: Id,
  ticketId: Id,
  updatedAt: Timestamp,
});
export type StoredTicketCost = z.infer<typeof StoredTicketCost>;

/**
 * Whether `next` is older than `stored` and must be dropped (ADR-0183). A ticket's finished
 * tasks only grow in number, and a finished task's cost only goes from unknown to known, so the
 * totals that count fewer finished tasks, or as many with more unknown, were read earlier.
 */
export function isStaleCost(
  stored: Pick<CostTotals, "completedRuns" | "unknownRuns">,
  next: Pick<CostTotals, "completedRuns" | "unknownRuns">,
): boolean {
  if (stored.completedRuns !== next.completedRuns) return stored.completedRuns > next.completedRuns;
  return next.unknownRuns > stored.unknownRuns;
}

/** Whether a project's stored totals were built from its past tasks, and if that read them all. */
export const TicketCostBuild = z.object({
  projectId: Id,
  builtAt: Timestamp,
  /** False when the one-time build reached its read cap: older tasks may be missing. */
  complete: z.boolean(),
});
export type TicketCostBuild = z.infer<typeof TicketCostBuild>;

/**
 * Tickets with stored totals that one project read returns (ADR-0028).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const MAX_COSTED_TICKETS = 2_000;
