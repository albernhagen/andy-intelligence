import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { useWaitingPlans } from "@/components/ProjectPlan";
import { useEpicsToBreakDown } from "@/components/setup/FirstStories";
import { useWaitingInterviews } from "@/lib/milestone-interview-queries";
import { useWaitingPlanChanges } from "@/lib/plan-change-queries";
import { waitingCounts } from "@/lib/needs-you";
import { useConfigChanges, useNeedsYou } from "@/lib/queries";

/**
 * The Needs-you numbers the header, sidebar, picker and inbox heading show: one per inbox row with
 * an action (AI-539): tickets (one per inbox card, AI-347), waiting epic breakdowns, project plans,
 * milestone interviews (AI-478, AI-485), plan changes (AI-774), security alert rows (AI-514), review
 * rows (AI-591), PRs
 * waiting for Andy's merge, pending config proposals and epics to break down. MCP `status`,
 * `list_needs_me` and the board's What's next count the same rows. Null until the inbox has loaded.
 */
export function useWaitingCounts() {
  const needsYou = useNeedsYou();
  const plans = useWaitingPlans();
  const breakdowns = useWaitingBreakdowns();
  const interviews = useWaitingInterviews();
  const planChanges = useWaitingPlanChanges();
  const config = useConfigChanges();
  // An epic with a drafted breakdown waiting is counted there, not under "to break down".
  const toBreakDown = useEpicsToBreakDown(
    undefined,
    breakdowns.shown.map((w) => w.epicKey),
  );
  if (!needsYou.data) return null;
  const {
    dependencyAlerts,
    waitingMerges,
    systemReviewAlerts,
    criticalBlockers,
    sectionProposals,
  } = needsYou.data;
  return waitingCounts(needsYou.data, {
    decisions: [...plans.shown, ...breakdowns.shown, ...interviews.shown, ...planChanges.shown],
    alerts: [...dependencyAlerts.groups, ...dependencyAlerts.problems],
    reviews: systemReviewAlerts,
    merges: waitingMerges.merges,
    configProposals: config.data ?? [],
    epicsToBreakDown: toBreakDown.shown,
    // AI-901: halting blockers with no row of their own.
    blockers: criticalBlockers,
    // AI-778: one row per project with weekly-review section proposals.
    sectionProposals,
  });
}

/** "1 waiting on you", "3 waiting on you": tickets, drafts and plans alike. */
export const waitingLabel = (n: number) => `${n} waiting on you`;
