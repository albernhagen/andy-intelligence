import type { z } from "zod";
import { Run, type RunStatus, type RunStep } from "../entities";

// ── RunStore ─────────────────────────────────────────────────────────────────
// Run records (ARCHITECTURE §5): one per executor run, linked to its ticket. Status changes are
// conditional on the current status, so a late or replayed callback can't undo a finished run.
// Errors are WorkTrackerError (`not_found`, `conflict`), mapped the same way by the API.

export const NewRun = Run.pick({
  projectId: true,
  ticketId: true,
  step: true,
  route: true,
  tier: true,
  deadline: true,
  prompt: true,
  maxTurns: true,
  attempt: true,
  retryOf: true,
  touches: true,
  reservedAdr: true,
  syncRun: true,
  fixRun: true,
  idea: true,
  routeSkips: true,
  deploymentId: true,
  verifyTicketIds: true,
  previewCheck: true,
  fetchHosts: true,
  milestoneId: true,
  evalCase: true,
});
export type NewRun = z.input<typeof NewRun>;

/** Fields a status change may set. */
export const RunPatch = Run.pick({
  status: true,
  startedAt: true,
  endedAt: true,
  tokensIn: true,
  tokensOut: true,
  costUsd: true,
  costIsEstimate: true,
  modelVersion: true,
  usage: true,
  quotaDelta: true,
  links: true,
  summary: true,
  error: true,
  failure: true,
  blockers: true,
  stoppedAtCap: true,
  executor: true,
  deadline: true,
  runnerWaitSince: true,
  runnerRestart: true,
  plan: true,
  branch: true,
  toolingFiles: true,
  neededPackages: true,
  packagesRequest: true,
  neededGoModules: true,
  pushGrantedAt: true,
  outcome: true,
  wouldAutoMerge: true,
  verification: true,
  previewVerdict: true,
  gateReasons: true,
  protectedFiles: true,
  outsideDocs: true,
  gateFlaggedAt: true,
  touchesCheck: true,
  touchesOutside: true,
  mergeAttemptedSha: true,
  mergeError: true,
  mergeMode: true,
  mergeVerdict: true,
  verdictReasons: true,
  metrics: true,
  syncRun: true,
  prSync: true,
  updatingSince: true,
  updatingHeadSha: true,
  queueUpdates: true,
  fixRun: true,
  prFix: true,
  evalGrade: true,
  startSha: true,
  scorerSampling: true,
  scorerGrades: true,
  webSearchCap: true,
  webSearches: true,
}).partial();
export type RunPatch = z.input<typeof RunPatch>;

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "running"];

/**
 * Read cap (ADR-0191, AI-1079): the most runs `listForTicket` reads, and `listActive` reads per
 * status. A read that reaches it returns the cut list and the adapter logs a warning.
 */
export const RUN_LIST_READ_MAX = 1_000;

export interface RunStore {
  /** A new run in `queued`, with a generated id and `createdAt`. */
  create(input: NewRun): Promise<Run>;
  get(runId: string): Promise<Run | null>;
  /**
   * Newest first, at most `RUN_LIST_READ_MAX`; with `step`, only that step's runs (AI-949:
   * refine dispatch reads refines only).
   */
  listForTicket(projectId: string, ticketId: string, step?: RunStep): Promise<Run[]>;
  /** Runs in `queued` or `running` for the project. At most `RUN_LIST_READ_MAX` per status. */
  listActive(projectId: string): Promise<Run[]>;
  /**
   * The project's runs whose `endedAt` is within [from, to], newest first (AI-70). Reads at most
   * `limit` runs; an adapter may count other projects' runs toward it. `complete` is false when
   * the cap was reached, so some runs may be missing.
   */
  listEndedBetween(
    projectId: string,
    from: string,
    to: string,
    limit: number,
  ): Promise<{ runs: Run[]; complete: boolean }>;
  /**
   * Applies the patch atomically, only if the run's status is one of `from` and, for a patch
   * that sets `mergeAttemptedSha`, it isn't already that value, and one that sets
   * `runnerRestart` finds none set; `conflict` otherwise, `not_found` when there
   * is no such run.
   */
  update(runId: string, patch: RunPatch, from: readonly RunStatus[]): Promise<Run>;
}
