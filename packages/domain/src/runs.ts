// Agent runs (M1.6a). The code lives in `runs/`, one module per concern (AI-727); this file
// keeps the package's public names, so callers import from "./runs" as before.
export {
  DEFAULT_ROUTE,
  HELPER_CALL_BUDGET_MICRO_USD,
  HELPER_CALLS,
  LEASE_LOST_ERROR,
  MAX_REFINE_RUNS_PER_TICKET,
  NO_PULL_REQUEST_ERROR,
  type RouteFallback,
  type RunResult,
} from "./runs/shared";
export { checkFix, checkPlanPackages, checkSync } from "./runs/result-checks";
export { refinePrompt } from "./runs/refine-prompt";
export { RunService } from "./runs/service";

/**
 * Public before the split but imported nowhere else in the repo (knip read them as used in
 * runs.ts). `@public` keeps them in the package's exports without a knip finding.
 *
 * @public
 */
export {
  EPIC_TASK_LIMITS,
  FIX_RUN_LIMITS,
  STARTABLE_STEPS,
  STEP_LIMITS,
  SYNC_RUN_LIMITS,
  sentBackLine,
  type LeaseOutcome,
  type LocalCaller,
  type RunCaller,
  type RunContext,
  type StartableStep,
  type WatchdogOutcome,
} from "./runs/shared";
/** @public */
export { buildGate } from "./runs/result-checks";
