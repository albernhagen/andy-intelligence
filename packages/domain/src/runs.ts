/**
 * Agent runs (M1.6a: Claude Code executor, ARCHITECTURE §7.1–7.2, §9). Andy starts a run on a
 * ticket; the executor dispatches it; the run fetches its instructions and reports back,
 * proving on every call that it is the run that was dispatched.
 */

import { RunReports } from "./run-service/reports";

export {
  DEFAULT_ROUTE,
  HELPER_CALLS,
  HELPER_CALL_BUDGET_MICRO_USD,
  MAX_REFINE_RUNS_PER_TICKET,
  LEASE_LOST_ERROR,
  NO_PULL_REQUEST_ERROR,
} from "./run-service/shared";
export type { RunResult, RouteFallback } from "./run-service/shared";
export { checkPlanPackages, checkSync, checkFix, refinePrompt } from "./run-service/checks";
/**
 * Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export { STARTABLE_STEPS } from "./run-service/shared";
/**
 * Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export type { RunCaller } from "./run-service/shared";

/**
 * The run service. Its methods live in layers under `run-service/` (AI-727), one concern each:
 * `base` (stores, routing, spend, shared steps), `gates` (start checks and prompts), `starts`,
 * `owner` (Andy's starts, plan decisions), `retries` (cancel, leases, deadlines, retries),
 * `requests` (project, epic, milestone, weekly, digest and verify tasks) and
 * `reports` (context, results, push grants). Each layer extends the one before it.
 */
export class RunService extends RunReports {}
