import {
  ACTIVE_RUN_STATUSES,
  type BillingType,
  type CostTotals,
  type QuotaDelta,
  type QuotaReading,
  type Run,
  type RunUsage,
  type TicketCost,
} from "@andy/contracts";
import { PROVIDER_BILLING } from "./provider-billing";
import { quotaFreshness } from "./quota";

/**
 * Cost per run, totalled per ticket (AI-67, ADR-0060). The subscription itself is flat-rate:
 * an estimate is what the run would have cost at API prices, not money spent.
 */

export const COST_RATES_AS_OF = "2026-12-02";

interface Rate {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  cacheReadUsdPerMTok: number;
  /** The 5-minute cache write price: 1.25 × input. */
  cacheWriteUsdPerMTok: number;
}

const OPUS: Rate = {
  inputUsdPerMTok: 4,
  outputUsdPerMTok: 20,
  cacheReadUsdPerMTok: 0.2,
  cacheWriteUsdPerMTok: 5,
};
const SONNET: Rate = {
  inputUsdPerMTok: 2,
  outputUsdPerMTok: 10,
  cacheReadUsdPerMTok: 0.1,
  cacheWriteUsdPerMTok: 2.5,
};
const HAIKU: Rate = {
  inputUsdPerMTok: 0.1,
  outputUsdPerMTok: 0.5,
  cacheReadUsdPerMTok: 0.01,
  cacheWriteUsdPerMTok: 0.125,
};
/** Fable 5.2, what the `fable` alias runs (AI-471). */
const FABLE: Rate = {
  inputUsdPerMTok: 8,
  outputUsdPerMTok: 40,
  cacheReadUsdPerMTok: 0.2,
  cacheWriteUsdPerMTok: 10,
};
const FABLE_5_1: Rate = {
  inputUsdPerMTok: 10,
  outputUsdPerMTok: 50,
  cacheReadUsdPerMTok: 0.25,
  cacheWriteUsdPerMTok: 12.5,
};

/** API list prices as of COST_RATES_AS_OF. Aliases are what a Route's model may hold. */
export const COST_RATES: Readonly<Record<string, Rate>> = {
  opus: OPUS,
  "claude-opus-5-5": OPUS,
  sonnet: SONNET,
  "claude-sonnet-5-5": SONNET,
  haiku: HAIKU,
  "claude-haiku-5-5": HAIKU,
  fable: FABLE,
  "claude-fable-5-2": FABLE,
  "claude-fable-5-1": FABLE_5_1,
};

const USD_DECIMALS = 1_000_000;
export const roundUsd = (usd: number) => Math.round(usd * USD_DECIMALS) / USD_DECIMALS;
const roundPct = (pct: number) => Math.round(pct * 10) / 10;

/** What the usage would cost at API prices; null for a model not in the table. */
export function estimateCostUsd(model: string, usage: RunUsage): number | null {
  const rate = Object.hasOwn(COST_RATES, model) ? COST_RATES[model] : undefined;
  if (!rate) return null;
  const perMillion =
    usage.inputTokens * rate.inputUsdPerMTok +
    usage.outputTokens * rate.outputUsdPerMTok +
    usage.cacheReadTokens * rate.cacheReadUsdPerMTok +
    usage.cacheWriteTokens * rate.cacheWriteUsdPerMTok;
  return roundUsd(perMillion / 1_000_000);
}

/**
 * The cost to store on a run. Pay-per-use: the reported amount is real money. Otherwise the rate
 * table, falling back to the harness's own API-equivalent figure for a model not in the table.
 * No usage on a subscription run means unknown, even if a figure came with it.
 */
export function runCost(
  model: string,
  billing: BillingType,
  usage: RunUsage | null,
  reportedUsd: number | null,
): { costUsd: number | null; costIsEstimate: boolean } {
  if (billing === "pay_per_use" && reportedUsd !== null) {
    return { costUsd: reportedUsd, costIsEstimate: false };
  }
  if (!usage) return { costUsd: null, costIsEstimate: billing === "subscription" };
  return { costUsd: estimateCostUsd(model, usage) ?? reportedUsd, costIsEstimate: true };
}

function windowDelta(
  window: "5h" | "weekly",
  before: QuotaReading[],
  after: QuotaReading[],
): number | null {
  const was = before.find((r) => r.window === window);
  const now = after.find((r) => r.window === window);
  // A reading Andy discarded (AI-74) isn't a baseline to measure usage from.
  if (!was || was.discarded || !now) return null;
  // A window that reset between the readings can't be compared; neither can a drop in usage.
  if (quotaFreshness(was, new Date(now.takenAt)) !== "fresh" || now.usedPct < was.usedPct) {
    return null;
  }
  return roundPct(now.usedPct - was.usedPct);
}

/**
 * Quota used since the last stored reading, per window; null when no window can be compared.
 * Each run is measured from the reading stored before its report, so it is approximate: reports
 * that overlap can read the same earlier reading and count the same usage twice.
 */
export function quotaDelta(before: QuotaReading[], after: QuotaReading[]): QuotaDelta | null {
  const delta = {
    "5h": windowDelta("5h", before, after),
    weekly: windowDelta("weekly", before, after),
  };
  return delta["5h"] === null && delta.weekly === null ? null : delta;
}

const addPct = (total: number | null, delta: number | null | undefined) =>
  delta === null || delta === undefined ? total : roundPct((total ?? 0) + delta);

/** What `costTotals` reads of an agent task. */
export type CostedRun = Pick<Run, "status" | "route" | "costUsd" | "usage">;

/**
 * Totals over the finished runs (AI-455); a run with no cost counts as unknown, not as $0. A
 * run on a pay-per-use provider is paid, whether its cost was reported or worked out from its
 * usage; any other is a subscription run, priced at API rates.
 */
export function costTotals(runs: readonly CostedRun[]): CostTotals {
  const done = runs.filter((r) => !ACTIVE_RUN_STATUSES.includes(r.status));
  let paid = 0;
  let subscription = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  for (const run of done) {
    if (PROVIDER_BILLING[run.route.provider] === "pay_per_use") paid += run.costUsd ?? 0;
    else subscription += run.costUsd ?? 0;
    if (run.usage) {
      const u = run.usage;
      tokensIn += u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
      tokensOut += u.outputTokens;
    }
  }
  return {
    paidCostUsd: roundUsd(paid),
    subscriptionCostUsd: roundUsd(subscription),
    tokensIn,
    tokensOut,
    completedRuns: done.length,
    unknownRuns: done.filter((r) => r.costUsd === null).length,
  };
}

/** The sum of several totals, e.g. an epic's tickets. */
export function sumCostTotals(all: readonly CostTotals[]): CostTotals {
  const sum = (pick: (t: CostTotals) => number) => all.reduce((n, t) => n + pick(t), 0);
  return {
    paidCostUsd: roundUsd(sum((t) => t.paidCostUsd)),
    subscriptionCostUsd: roundUsd(sum((t) => t.subscriptionCostUsd)),
    tokensIn: sum((t) => t.tokensIn),
    tokensOut: sum((t) => t.tokensOut),
    completedRuns: sum((t) => t.completedRuns),
    unknownRuns: sum((t) => t.unknownRuns),
  };
}

/** Paid plus subscription: the one figure older readers show. */
export const totalCostUsd = (t: Pick<CostTotals, "paidCostUsd" | "subscriptionCostUsd">) =>
  roundUsd(t.paidCostUsd + t.subscriptionCostUsd);

/** A ticket's totals with the quota its finished runs used. */
export function ticketCost(runs: readonly Run[]): TicketCost {
  const done = runs.filter((r) => !ACTIVE_RUN_STATUSES.includes(r.status));
  let fiveHour: number | null = null;
  let weekly: number | null = null;
  for (const run of done) {
    fiveHour = addPct(fiveHour, run.quotaDelta?.["5h"]);
    weekly = addPct(weekly, run.quotaDelta?.weekly);
  }
  const totals = costTotals(done);
  return {
    ...totals,
    estimatedCostUsd: totalCostUsd(totals),
    quotaDelta: { "5h": fiveHour, weekly },
  };
}
