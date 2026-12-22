import type { DashboardWeek, ProjectIdle } from "@andy/contracts";
import { dateOnly, dateTime } from "@/lib/format";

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

/** Why a project starts nothing, in a few words (AI-1064; the settings say it in full). */
const IDLE_TEXT: Record<NonNullable<ProjectIdle["reason"]>, string> = {
  paused: "Paused",
  auto_build_off: "Auto-build off",
  quota_reserve: "Quota at its reserve",
  nothing_ready: "No Ready tickets",
  project_cap: "At its agent-tasks-at-once dial",
  global_cap: "Agent tasks across all projects at their cap",
  prs_waiting_cap: "Open agent PRs fill the cap",
  quota_warn: "Quota at warn: one agent task at a time",
  spend_cap: "A paid agent task would pass a spend cap",
  touches_overlap: "Ready tickets touch files of tasks in flight",
  milestone_held: "Ready tickets wait for their milestone's approval",
  size_held: "Ready tickets are above the Tolerance's size",
  epic_cap: "Ready tickets wait for their epic's runs at once",
};

/** The last merge, or that none was found, and how far back the capped read looked. */
export function lastMergeText(p: Pick<ProjectIdle, "lastMergeAt" | "mergesReadBack">): string {
  if (p.lastMergeAt) return dateTime(p.lastMergeAt);
  if (p.mergesReadBack) return `No merge found back to ${dateOnly(p.mergesReadBack)}`;
  return "Never merged";
}

/** The idle reason in a few words; with none, whether the project stalled anyway. */
export function idleReasonText(p: Pick<ProjectIdle, "reason" | "stalled">): string {
  if (p.reason) return IDLE_TEXT[p.reason];
  return p.stalled ? "No reason recorded" : "Not idle";
}

/** AI-988: one line per open stall with what was done about it, every project in turn. */
export function stallDoneLines(idle: readonly Pick<ProjectIdle, "key" | "stallsDone">[]): string[] {
  return idle.flatMap((p) => p.stallsDone.map((s) => `${p.key} · ${s.ticketKey}: ${s.done}`));
}

/** AI-987: the open stall count, or "Not read" when the stall records weren't read. */
export function openStallsText(p: Pick<ProjectIdle, "openStalls">): string {
  return p.openStalls === null ? "Not read" : String(p.openStalls);
}
