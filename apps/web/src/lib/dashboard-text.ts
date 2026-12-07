import type { DashboardWeek } from "@andy/contracts";

/**
 * AI-623: "3 with unknown cost (2 no usage reported, 1 price unknown)", or "" when every task's
 * cost is known. No usage: the task failed or stopped before reporting tokens. Price unknown:
 * it reported tokens on a model the price table doesn't list.
 */
export function unknownCostText(weeks: readonly DashboardWeek[]): string {
  const sum = (pick: (w: DashboardWeek) => number) => weeks.reduce((n, w) => n + pick(w), 0);
  const unknown = sum((w) => w.cost.unknownCostRuns);
  if (!unknown) return "";
  const reasons = [
    [sum((w) => w.cost.noUsageRuns), "no usage reported"],
    [sum((w) => w.cost.priceUnknownRuns), "price unknown"],
  ] as const;
  const why = reasons.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  return `${unknown} with unknown cost${why.length ? ` (${why.join(", ")})` : ""}`;
}
