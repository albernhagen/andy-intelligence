import type { HeadCheck, RequiredCheck } from "@andy/contracts";
import { judgedScans } from "./code-scanning";

const FAILED = new Set(["failure", "timed_out"]);
const PASSED = new Set(["success", "neutral", "skipped"]);

/** What the PR's required checks say on its head. */
export interface ChecksState {
  /** Required checks that failed, with when the last of them finished (null: unknown). */
  failed: string[];
  failedAt: string | null;
  /** Required checks not passed and not failed: cancelled, still running, or never run. */
  waiting: string[];
}

/**
 * The required checks' state on a head: `required` the branch rules' checks, `checks` the head's
 * latest runs. A code scanning tool counts once its run is on the head (AI-1124),
 * failed when its alerts block the merge (AI-1484).
 */
export function checksState(
  required: readonly RequiredCheck[],
  checks: readonly HeadCheck[],
): ChecksState {
  const failed: string[] = [];
  const waiting: string[] = [];
  const failedTimes: string[] = [];
  const judged = judgedScans(required, checks);
  for (const name of new Set(judged.required.map((r) => r.name))) {
    const runs = judged.checks.filter((c) => c.name === name);
    const bad = runs.find((c) => c.status === "completed" && FAILED.has(c.conclusion ?? ""));
    if (bad) {
      failed.push(name);
      if (bad.completedAt) failedTimes.push(bad.completedAt);
      continue;
    }
    if (!runs.some((c) => c.status === "completed" && PASSED.has(c.conclusion ?? ""))) {
      waiting.push(name);
    }
  }
  // The newest failure counts: the PR has been red at least since then.
  const failedAt = failedTimes.sort().at(-1) ?? null;
  return { failed, failedAt, waiting };
}
