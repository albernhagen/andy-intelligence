import {
  ACTIVE_RUN_STATUSES,
  CatalogAlias,
  type BillingType,
  type ModelCatalog,
  type ModelPrice,
  type CostTotals,
  type QuotaDelta,
  type QuotaReading,
  type Run,
  type RunUsage,
  type TicketCost,
} from "@andy/contracts";
import { catalogPrice, DEFAULT_MODEL_CATALOG } from "./model-catalog";
import { PROVIDER_BILLING } from "./provider-billing";
import { quotaFreshness } from "./quota";

/**
 * Cost per run, totalled per ticket (AI-67, ADR-0060). The subscription itself is flat-rate:
 * an estimate is what the run would have cost at API prices, not money spent.
 */

export const COST_RATES_AS_OF = "2026-12-02";

type Rate = ModelPrice;

/**
 * API list prices in the code's catalog (AI-477), by id and by alias: what a Route's model may
 * hold. `costRatesOf` gives the same table for the stored catalog, read at run time.
 */
export function costRatesOf(catalog: ModelCatalog): Readonly<Record<string, Rate>> {
  const rates: Record<string, Rate> = {};
  for (const m of Object.values(catalog.models)) rates[m.id] = m.price;
  for (const alias of [...CatalogAlias.options, "opusplan"]) {
    const price = catalogPrice(catalog, alias);
    if (price) rates[alias] = price;
  }
  return rates;
}

export const COST_RATES: Readonly<Record<string, Rate>> = costRatesOf(DEFAULT_MODEL_CATALOG);

const USD_DECIMALS = 1_000_000;
export const roundUsd = (usd: number) => Math.round(usd * USD_DECIMALS) / USD_DECIMALS;
const roundPct = (pct: number) => Math.round(pct * 10) / 10;

/** What the usage would cost at API prices; null for a model not in the table. */
export function estimateCostUsd(
  model: string,
  usage: RunUsage,
  rates: Readonly<Record<string, Rate>> = COST_RATES,
): number | null {
  const rate = Object.hasOwn(rates, model) ? rates[model] : undefined;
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
  rates: Readonly<Record<string, Rate>> = COST_RATES,
): { costUsd: number | null; costIsEstimate: boolean } {
  if (billing === "pay_per_use" && reportedUsd !== null) {
    return { costUsd: reportedUsd, costIsEstimate: false };
  }
  if (!usage) return { costUsd: null, costIsEstimate: billing === "subscription" };
  return { costUsd: estimateCostUsd(model, usage, rates) ?? reportedUsd, costIsEstimate: true };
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
