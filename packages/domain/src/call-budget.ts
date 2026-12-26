import type { Project, ProjectPriority } from "@andy/contracts";

/**
 * The GitHub call budget for hourly passes (AI-1062). Every project shares one GitHub App limit
 * (5,000 calls an hour); it ran out on Dec 6 and Dec 13 with two projects. When the hour's calls
 * left fall low, the hourly passes that only catch up on missed events (open PR pass, fix sweep,
 * PR sweep, unowned PR sweep) wait for the next hour, low-priority projects first, so the calls
 * left go to starts, merges, the gate and high-priority projects. Webhook handling of the event
 * itself and starts Andy triggers are never delayed here. Below 10% left, the existing stop
 * (`LOW_QUOTA_RESERVE`) already skips every project's passes.
 */

/** Under this share of the hour's calls left, low-priority projects' hourly passes wait. */
export const LOW_CALL_BUDGET_SHARE = 0.4;
/** Under this share, normal-priority passes wait too; only high-priority ones run. */
export const VERY_LOW_CALL_BUDGET_SHARE = 0.25;

/** The hourly passes the budget can delay; the name is logged. */
export type HourlyPass = "open PR pass" | "pull request sweep" | "fix sweep" | "unowned PR sweep";

/** A fresh limit reading (`GitHubApiLimit.remaining`); null when there is none. */
export type CallBudgetReading = { remaining: number; limit: number } | null;

/** The lowest priority whose hourly passes still run at this reading; null: all run. */
function lowestRunning(reading: CallBudgetReading): ProjectPriority | null {
  if (!reading || !(reading.limit > 0)) return null;
  const share = reading.remaining / reading.limit;
  if (share < VERY_LOW_CALL_BUDGET_SHARE) return "high";
  if (share < LOW_CALL_BUDGET_SHARE) return "normal";
  return null;
}

/** True when a project of `priority` waits for the next hour at this reading. */
export function callBudgetDelays(
  priority: ProjectPriority | undefined,
  reading: CallBudgetReading,
): boolean {
  const lowest = lowestRunning(reading);
  if (lowest === null) return false;
  const p = priority ?? "normal";
  if (lowest === "high") return p !== "high";
  return p === "low";
}

/**
 * Whether the project's `pass` waits for the next hour at this reading. A delayed pass is logged
 * with the project, the pass and the calls left. No reading (none in the last 10 minutes, or
 * GitHub's reset has passed): the pass runs as before.
 */
export function delayHourlyPass(
  project: Pick<Project, "id"> & Partial<Pick<Project, "dispatchPriority">>,
  pass: HourlyPass,
  reading: CallBudgetReading,
): boolean {
  if (!callBudgetDelays(project.dispatchPriority, reading) || !reading) return false;
  console.log(
    JSON.stringify({
      severity: "INFO",
      message: "hourly pass delayed: GitHub call budget low",
      component: "call-budget",
      projectId: project.id,
      pass,
      priority: project.dispatchPriority ?? "normal",
      callsLeft: reading.remaining,
      limit: reading.limit,
    }),
  );
  return true;
}
