import type { CostTotals, QuotaDelta, TicketCost } from "@andy/contracts";
import { ticketCost } from "@andy/domain";
import { useRuns } from "@/lib/queries";

/** "5h +3.2%, weekly +0.4%", or null with nothing to show. */
export function formatQuotaDelta(delta: QuotaDelta): string | null {
  const parts = [
    delta["5h"] !== null ? `5h +${delta["5h"]}%` : null,
    delta.weekly !== null ? `weekly +${delta.weekly}%` : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? parts.join(", ") : null;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const usd = (amount: number) => "$" + amount.toFixed(2);

/** "1.2M tokens in, 34K out", or null when no finished task reported usage. */
export function formatTokens(t: Pick<CostTotals, "tokensIn" | "tokensOut">): string | null {
  if (t.tokensIn + t.tokensOut === 0) return null;
  return `${compact.format(t.tokensIn)} tokens in, ${compact.format(t.tokensOut)} out`;
}

/**
 * "Cost $0.42 paid, ~$1.50 subscription (estimate)": paid is money spent, subscription is what
 * the usage would have cost at API prices (AI-455). "Cost unknown" when no finished task has a
 * cost; `partial` marks totals that may miss tickets or older tasks.
 */
export function formatMoney(t: CostTotals, partial = false): string {
  if (t.unknownRuns === t.completedRuns) return "Cost unknown";
  const paid = t.paidCostUsd > 0 ? `${usd(t.paidCostUsd)} paid` : null;
  const subscription =
    t.subscriptionCostUsd > 0 || !paid
      ? `~${usd(t.subscriptionCostUsd)} subscription (estimate)`
      : null;
  const money = [paid, subscription].filter(Boolean).join(", ");
  return `Cost ${money}${partial ? ", partial" : ""}`;
}

/** "2 agent tasks unknown", or null: finished tasks whose cost isn't in the money shown. */
export function formatUnknown(t: Pick<CostTotals, "unknownRuns">): string | null {
  if (t.unknownRuns === 0) return null;
  return `${t.unknownRuns} ${t.unknownRuns === 1 ? "agent task" : "agent tasks"} unknown`;
}

/** A roll-up's line (AI-456): money, tokens and unknown tasks, as an epic's or a milestone's. */
export function formatCostTotals(t: CostTotals, partial = false): string {
  return [formatMoney(t, partial), formatTokens(t), formatUnknown(t)].filter(Boolean).join(" · ");
}

/**
 * The short form for a board card or a roadmap row (AI-456): "$0.42 paid, ~$1.50 est.", or
 * "Cost unknown". The "~" and "est." mark subscription use priced at API rates, not money spent.
 */
export function formatCostShort(t: CostTotals): string {
  if (t.unknownRuns === t.completedRuns) return "Cost unknown";
  const paid = t.paidCostUsd > 0 ? usd(t.paidCostUsd) + " paid" : null;
  const subscription =
    t.subscriptionCostUsd > 0 || !paid ? "~" + usd(t.subscriptionCostUsd) + " est." : null;
  return [paid, subscription].filter(Boolean).join(", ");
}

export function formatTicketCost(cost: TicketCost): string {
  const quota = formatQuotaDelta(cost.quotaDelta);
  return [formatMoney(cost), formatTokens(cost), quota && `quota ${quota}`, formatUnknown(cost)]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The ticket's total from the runs the panel already polls, with the API's own function, so it
 * moves when a run ends. Nothing until a run has finished.
 */
export function TicketCostLine(path: { projectId: string; ticketId: string }) {
  const runs = useRuns(path).data;
  if (!runs) return null;
  const cost = ticketCost(runs);
  if (cost.completedRuns === 0) return null;
  return (
    <p aria-label="Ticket cost" className="text-sm text-muted-foreground">
      {formatTicketCost(cost)}
    </p>
  );
}
