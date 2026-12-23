import type { FixWaitReason, Project, QuotaLevel } from "@andy/contracts";
import { atGlobalCap, atWarnCap } from "./dispatch-caps";

/** Whether a fix run (ADR-0178) may start now: the caps it shares with sync runs (ADR-0083). */

export interface FixCounts {
  /** Runs in flight across all projects, of any step. */
  globalActive: number;
  quotaLevel: QuotaLevel;
  /** Another run of the PR's ticket is in flight. */
  ticketBusy: boolean;
}

/** Whether a fix run may start for a PR, or why it waits. Counts like a sync run (ADR-0083). */
export function mayFix(
  project: Pick<Project, "paused" | "buildEnabled">,
  counts: FixCounts,
): "start" | FixWaitReason {
  if (!project.buildEnabled) return "builds_off";
  if (project.paused) return "paused";
  if (atGlobalCap(counts)) return "global_cap";
  if (counts.quotaLevel === "pause") return "quota_reserve";
  if (atWarnCap(counts)) return "quota_warn";
  if (counts.ticketBusy) return "ticket_busy";
  return "start";
}
