import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { useWaitingPlans } from "@/components/ProjectPlan";
import { waitingCounts } from "@/lib/needs-you";
import { useNeedsYou } from "@/lib/queries";

/**
 * The Needs-you numbers the header, sidebar and picker show: tickets (one per inbox card, AI-347)
 * plus each epic breakdown and project plan waiting for approval (AI-478), so a waiting draft
 * never reads as 0. Null until the inbox has loaded.
 */
export function useWaitingCounts() {
  const needsYou = useNeedsYou();
  const plans = useWaitingPlans();
  const breakdowns = useWaitingBreakdowns();
  return needsYou.data ? waitingCounts(needsYou.data, [...plans.shown, ...breakdowns.shown]) : null;
}

/** "1 waiting on you", "3 waiting on you": tickets, drafts and plans alike. */
export const waitingLabel = (n: number) => `${n} waiting on you`;
