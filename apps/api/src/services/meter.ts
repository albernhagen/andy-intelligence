import type { AppDeps } from "../app";
import { meterReads } from "../read-meter";

/**
 * Each metered store's read methods (AI-315), listed so a write is never counted and a new read
 * isn't missed. Production counts every read at the Firestore SDK instead (AI-710,
 * `readsCountedAtSource`); these lists meter the in-memory stores tests and local dev use: `read-meter.test.ts` checks the lists against every store's methods.
 */
export const METERED_READS = {
  tracker: [
    "getProject",
    "listProjects",
    "getTicket",
    "listTickets",
    "listTicketsChangedSince",
    "getTicketByKey",
    "countByStage",
    "countChildrenByStage",
    "listEvents",
    "getLatestPullRequest",
    "listStageChanges",
    "listNeedsYouRaises",
    "getQuestion",
    "listQuestions",
  ],
  runs: ["get", "listForTicket", "listActive", "listEndedBetween"],
  configChanges: [
    "get",
    "listForProject",
    "listGlobal",
    "listPending",
    "latestDecision",
    "getLookupCursor",
    "listRouted",
    "listAcceptedForPullRequest",
    "listForImprove",
    "listAgentFileNotes",
  ],
  reviewFindings: ["recent", "forPull"],
  releaseNotes: ["get", "listForProject"],
  milestones: ["list", "get"],
  systemReviews: ["get", "list"],
  changeRecords: ["get", "listDue", "listForSource"],
  improveRuns: ["get", "list"],
  taskEvals: [
    "get",
    "listRecent",
    "getCandidate",
    "listCandidates",
    "listActiveCandidates",
    "listWaitingCandidates",
  ],
  reviewDispatches: ["get", "getReviews"],
  quota: ["latest", "clearsSince"],
  deployments: ["get", "list", "latestGood"],
  releaseRequests: ["get", "list"],
  routing: ["getGlobal", "getProject"],
  spendLedger: ["get", "totals", "totalsByProvider"],
  spendCapsStore: ["getGlobal", "getHostingCost"],
  modelCatalogStore: ["get"],
  ticketCosts: ["list", "listUpdatedSince", "getBuild"],
  dashboardDays: ["list"],
  codeHostCallDays: ["list"],
  stageMoves: ["get"],
  ticketSnapshots: ["get"],
  prOutcomes: ["listMergedBetween", "listLatestMerged"],
  projectLogos: ["get"],
  spendNotices: ["get"],
  dependencyBumps: ["get"],
  catchUps: ["get"],
  autopilotLog: ["get"],
  itemChats: ["get"],
  projectVersions: ["get"],
  mergeQueues: ["get"],
  fileLeases: ["get"],
} satisfies { [K in keyof AppDeps]?: readonly (keyof NonNullable<AppDeps[K]> & string)[] };

/**
 * The writes that change what a cached all-projects view shows (AI-708: the roadmap, the
 * config-change lists), per store: each moves the all-projects counter. `read-meter.test.ts`
 * checks every method of these stores is a read, listed here, or in `NOT_SHOWN_WRITES`, so a new
 * write can't be left out unseen.
 */
export const ALL_PROJECTS_WRITES = {
  milestones: ["create", "replace"],
  epicBreakdowns: ["put"],
  configChanges: [
    "createPending",
    "decide",
    "appendReason",
    "setPrOpening",
    "setScope",
    "route",
    "attachTicket",
    "unroute",
    "reopen",
  ],
} as const satisfies { [K in keyof AppDeps]?: readonly (keyof NonNullable<AppDeps[K]> & string)[] };

/**
 * Writes of those stores that no cached view shows: a sweep's cursor,
 * the settings change log (applied changes, never in the pending or routed lists), and the
 * repeated problems and left-out edits waiting for Improve (AI-1118, AI-1575: no screen lists them), and the daily count of
 * automatic platform feedback (AI-1213: no screen shows it).
 */
export const NOT_SHOWN_WRITES: Partial<Record<keyof typeof ALL_PROJECTS_WRITES, string[]>> = {
  configChanges: [
    "setLookupCursor",
    "append",
    "markReverted",
    "recordForImprove",
    "takeForImprove",
    "settleAgentFileNotes",
    "takePlatformFeedbackSlot",
    "releasePlatformFeedbackSlot",
  ],
};

/** `deps` with each store's reads counted per request and per dispatch (AI-315). */
export function metered(deps: AppDeps): AppDeps {
  if (deps.readsCountedAtSource) return deps;
  const out: Record<string, unknown> = { ...deps };
  for (const [key, reads] of Object.entries(METERED_READS)) {
    const store = deps[key as keyof typeof METERED_READS];
    if (store) out[key] = meterReads(store, reads as never);
  }
  return out as unknown as AppDeps;
}
