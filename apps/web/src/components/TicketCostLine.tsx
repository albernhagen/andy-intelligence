import type { CostTotals, QuotaDelta, Ticket, TicketCost } from "@andy/contracts";
import {
  ticketCost,
  ticketEstimate,
  type RemainingEstimate,
  type SizeEstimate,
} from "@andy/domain";
import { useRuns } from "@/lib/queries";
import { useRoadmap } from "@/lib/roadmap";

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
 * "Cost so far: $0.42 paid, ~$1.50 subscription use at API prices" (AI-455, AI-516): what has
 * been spent, never an estimate of what is left. Paid is money spent; subscription use is priced
 * at API rates. "Cost unknown" when no finished task has a cost; `partial` marks totals that may
 * miss tickets or older tasks. `label` names whose cost it is, e.g. an epic's own drafting tasks.
 */
export function formatMoney(t: CostTotals, partial = false, label = "Cost so far"): string {
  if (t.unknownRuns === t.completedRuns) return "Cost unknown";
  const paid = t.paidCostUsd > 0 ? `${usd(t.paidCostUsd)} paid` : null;
  const subscription =
    t.subscriptionCostUsd > 0 || !paid
      ? `~${usd(t.subscriptionCostUsd)} subscription use at API prices${paid ? "" : " ($0 paid)"}`
      : null;
  const money = [paid, subscription].filter(Boolean).join(", ");
  return `${label}: ${money}${partial ? ", partial" : ""}`;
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
 * The short form for a board card or a roadmap row (AI-456, AI-516): "$0.42 paid + ~$1.50 so
 * far", or "Cost unknown". "So far" marks money already spent; "~" marks subscription use priced
 * at API rates.
 */
export function formatCostShort(t: CostTotals): string {
  if (t.unknownRuns === t.completedRuns) return "Cost unknown";
  const paid = t.paidCostUsd > 0 ? usd(t.paidCostUsd) + " paid" : null;
  const subscription = t.subscriptionCostUsd > 0 || !paid ? "~" + usd(t.subscriptionCostUsd) : null;
  return [paid, subscription].filter(Boolean).join(" + ") + " so far";
}

/** "$1.20 to $3.40", or one figure when both ends round the same. */
export function formatRange(lowUsd: number, highUsd: number): string {
  return usd(lowUsd) === usd(highUsd) ? usd(lowUsd) : usd(lowUsd) + " to " + usd(highUsd);
}

const tickets = (n: number) => n + (n === 1 ? " ticket" : " tickets");

/**
 * "Est. to build: $12.00 to $30.00 (4 tickets; 2 not estimated)" (AI-457, AI-516): what an
 * epic's or a milestone's unfinished tickets are likely to cost still. Null when none could be
 * estimated (`noBuildEstimate` says why).
 */
export function formatRemaining(e: RemainingEstimate): string | null {
  if (e.estimatedTickets === 0) return null;
  const missing = e.unestimatedTickets > 0 ? "; " + e.unestimatedTickets + " not estimated" : "";
  return (
    "Est. to build: " +
    formatRange(e.remainingLowUsd, e.remainingHighUsd) +
    " (" +
    tickets(e.estimatedTickets) +
    missing +
    ")"
  );
}

/** The short form for a roadmap row: "~$12.00 to $30.00 to build". */
export function formatRemainingShort(e: RemainingEstimate): string | null {
  if (e.estimatedTickets === 0) return null;
  return "~" + formatRange(e.remainingLowUsd, e.remainingHighUsd) + " to build";
}

/**
 * Why an epic has no build estimate (AI-516), or null when it has one or nothing is left to
 * build. Estimates come from finished tickets of the same size (at least 3).
 */
export function noBuildEstimate(e: RemainingEstimate, tickets: number): string | null {
  if (e.estimatedTickets > 0) return null;
  if (tickets === 0) {
    return "No build estimate yet: this epic has no tickets. Once its tickets exist, each one's size gives the estimate.";
  }
  if (e.unestimatedTickets === 0) return null;
  const open = e.unestimatedTickets === 1 ? "its open ticket has" : "its open tickets have";
  return (
    "No build estimate yet: " +
    open +
    " no size, or too few finished tickets of that size (3 needed) to go on."
  );
}

/** "Est. to build: $1.20 to $3.40, from 12 finished M tickets in all projects" (AI-457, AI-516). */
export function formatTicketEstimate(e: SizeEstimate, size: string): string {
  const where = e.from === "project" ? "in this project" : "in all projects";
  return (
    "Est. to build: " +
    formatRange(e.lowUsd, e.highUsd) +
    ", from " +
    e.samples +
    " finished " +
    size +
    " tickets " +
    where
  );
}

export function formatTicketCost(cost: TicketCost, label?: string): string {
  const quota = formatQuotaDelta(cost.quotaDelta);
  return [
    formatMoney(cost, false, label),
    formatTokens(cost),
    quota && `quota ${quota}`,
    formatUnknown(cost),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The ticket's total from the runs the panel already polls, with the API's own function, so it
 * moves when a run ends. Nothing until a run has finished. An epic's own tasks draft its plan and
 * tickets, so its line says "Drafting cost so far" (AI-516): its build cost is its tickets'.
 */
export function TicketCostLine({
  epic = false,
  ...path
}: {
  projectId: string;
  ticketId: string;
  epic?: boolean;
}) {
  const runs = useRuns(path).data;
  if (!runs) return null;
  const cost = ticketCost(runs);
  if (cost.completedRuns === 0) return null;
  return (
    <p aria-label="Ticket cost" className="text-sm text-muted-foreground">
      {formatTicketCost(cost, epic ? "Drafting cost so far" : undefined)}
    </p>
  );
}

/**
 * What an unfinished ticket is likely to cost (AI-457): the range finished tickets of its size
 * did cost, from the roadmap's read (shared with the Roadmap screen). Nothing for an epic, a
 * finished ticket, one with no size, or a size with too few finished tickets.
 */
export function TicketEstimateLine({ ticket }: { ticket: EstimatedTicket }) {
  // Only a ticket that can have an estimate reads the roadmap (from the shared query cache).
  const eligible = ticketEstimate(ticket, ANY_ESTIMATE) !== null;
  return eligible ? <EstimateLine ticket={ticket} /> : null;
}

type EstimatedTicket = Pick<Ticket, "projectId" | "type" | "stage" | "size" | "archived">;

const ANY: SizeEstimate = { lowUsd: 0, highUsd: 0, samples: 0, from: "project" };
const ANY_ESTIMATE = { S: ANY, M: ANY, L: ANY };

function EstimateLine({ ticket }: { ticket: EstimatedTicket }) {
  const model = useRoadmap(ticket.projectId).data?.projects[0]?.estimates;
  const estimate = model ? ticketEstimate(ticket, model) : null;
  if (!estimate || !ticket.size) return null;
  return (
    <p aria-label="Ticket cost estimate" className="text-sm text-muted-foreground">
      {formatTicketEstimate(estimate, ticket.size)}
    </p>
  );
}
