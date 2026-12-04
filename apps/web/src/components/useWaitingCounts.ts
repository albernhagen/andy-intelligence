import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { useWaitingReviews } from "@/components/MilestoneReview";
import { useWaitingPlans } from "@/components/ProjectPlan";
import { useWaitingInterviews } from "@/lib/milestone-interview-queries";
import { waitingCounts } from "@/lib/needs-you";
import { useNeedsYou } from "@/lib/queries";

/**
 * The Needs-you numbers the header, sidebar and picker show: tickets (one per inbox card, AI-347)
 * plus each epic breakdown and project plan waiting for approval (AI-478) and each milestone
 * interview whose draft asks questions (AI-485) and each milestone review waiting (AI-483), so a waiting draft never reads as 0,
 * and each security alert row, one per repo and package (AI-514). Null until the inbox has loaded.
 */
export function useWaitingCounts() {
  const needsYou = useNeedsYou();
  const plans = useWaitingPlans();
  const breakdowns = useWaitingBreakdowns();
  const interviews = useWaitingInterviews();
  const reviews = useWaitingReviews();
  return needsYou.data
    ? waitingCounts(
        needsYou.data,
        [...plans.shown, ...breakdowns.shown, ...interviews.shown, ...reviews.shown],
        needsYou.data.dependencyAlerts.groups,
      )
    : null;
}

/** "1 waiting on you", "3 waiting on you": tickets, drafts and plans alike. */
export const waitingLabel = (n: number) => `${n} waiting on you`;
