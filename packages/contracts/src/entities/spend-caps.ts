import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Spend caps for paid models (M10: Paid models + spend caps, AI-235: M10.3). Integer
 * micro-dollars (1 USD = 1,000,000), never floats. The global caps are the ceiling; a project can
 * only lower them (routing-and-policy.md). The rule that reads them is `maySpend` in
 * `@andy/domain`; the ledger (AI-234: M10.2) enforces the same thresholds atomically.
 */

/** A non-negative whole number of micro-dollars. Local: AI-234's `MicroUsd` is the shared one. */
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** The control plane's caps: every paid task, every project, and all projects together. */
export const SpendCaps = z.object({
  dailyMicroUsd: amount,
  monthlyMicroUsd: amount,
  perTaskMicroUsd: amount,
});
export type SpendCaps = z.infer<typeof SpendCaps>;

/**
 * The global caps as stored (AI-276), stamped with when they were last saved. Nothing stored
 * means the code defaults (`DEFAULT_SPEND_CAPS`).
 */
export const StoredSpendCaps = SpendCaps.extend({ updatedAt: Timestamp });
export type StoredSpendCaps = z.infer<typeof StoredSpendCaps>;

/** A stamp later than `previous` and not before `now`, so a save never reuses a stamp. */
export function nextSpendCapsStamp(previous: string | null, now: Date): string {
  const floor = previous === null ? 0 : Date.parse(previous) + 1;
  return new Date(Math.max(now.getTime(), floor)).toISOString();
}

/** A project's own caps; a missing or null field takes the global value. */
export const ProjectSpendCaps = z.object({
  dailyMicroUsd: amount.nullable().optional(),
  monthlyMicroUsd: amount.nullable().optional(),
  perTaskMicroUsd: amount.nullable().optional(),
});
export type ProjectSpendCaps = z.infer<typeof ProjectSpendCaps>;

/**
 * The shipped defaults, used while no global caps are stored (AI-276): $5 a day, $50 a month,
 * $2 per task. Andy chose them on AI-227: M10.1: Spend design, question 1 (2026-11-21).
 * Projects take the global caps unless they set lower ones; paid providers stay disabled.
 */
export const DEFAULT_SPEND_CAPS: SpendCaps = {
  dailyMicroUsd: 5_000_000,
  monthlyMicroUsd: 50_000_000,
  perTaskMicroUsd: 2_000_000,
};

/** The caps one call is checked against, after a project's own caps narrowed the global ones. */
export const EffectiveSpendCaps = z.object({
  per_task: amount,
  project_daily: amount,
  project_monthly: amount,
  global_daily: amount,
  global_monthly: amount,
});
export type EffectiveSpendCaps = z.infer<typeof EffectiveSpendCaps>;

/**
 * Which cap a call would pass. Same names as the ledger's `SpendCapName` (AI-234).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export type SpendCapKey = keyof EffectiveSpendCaps;

/** Micro-dollars counted so far in the current UTC day and month. */
const Window = z.object({
  dayMicroUsd: amount,
  monthMicroUsd: amount,
});
export const SpendSoFar = z.object({ project: Window, global: Window });
export type SpendSoFar = z.infer<typeof SpendSoFar>;

// ── Platform cost (AI-1351) ──────────────────────────────────────────────────

/**
 * What the whole platform should cost a month (Andy, 2026-12-29): hosting plus every model call
 * the platform makes, development agent work on the subscription excluded. A target shown against
 * this month's total, not a cap: the model caps and the hosting budget hold it.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const PLATFORM_MONTHLY_TARGET_MICRO_USD = 20_000_000;

/** A calendar month, `YYYY-MM`. */
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/**
 * This month's hosting cost so far, as the cloud billing budget last reported it (several times a
 * day, net of credits). Stored as the latest report; an older month's report never replaces it.
 */
export const HostingCost = z.object({
  month: Month,
  costMicroUsd: amount,
  budgetMicroUsd: amount,
  reportedAt: Timestamp,
});
export type HostingCost = z.infer<typeof HostingCost>;

/**
 * This month's platform cost against the target: model spend (all projects, the spend ledger)
 * plus hosting. `hostingMicroUsd` is null until this month's first hosting report (not zero);
 * `modelsMicroUsd` is null when the ledger can't be read. `totalMicroUsd` is null then too (hosting alone would understate the month).
 */
export const PlatformMonth = z.object({
  month: Month,
  modelsMicroUsd: amount.nullable(),
  hostingMicroUsd: amount.nullable(),
  hostingReportedAt: Timestamp.nullable(),
  /** Null while model spend is unknown: hosting alone would understate the month. */
  totalMicroUsd: amount.nullable(),
  targetMicroUsd: amount,
});
export type PlatformMonth = z.infer<typeof PlatformMonth>;

/** Whether `next` should replace `stored` as the latest hosting report: a later month, or later in the same one. */
export function replacesHostingCost(stored: HostingCost | null, next: HostingCost): boolean {
  if (stored === null) return true;
  if (next.month !== stored.month) return next.month > stored.month;
  return Date.parse(next.reportedAt) >= Date.parse(stored.reportedAt);
}
