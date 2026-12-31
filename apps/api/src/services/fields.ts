import { criticalEmail, digestEmail } from "./digest";
import { baselineReads, boardReads, tokenVerifiers, type MergeReadContext } from "./readers";
import type { Services } from "./types";
/**
 * The `Services` object routes and MCP tools read, picked from what the phases built. A service
 * a module builds is one line here, beside its field in `Services` (`types.ts`). `services`
 * returns the finished object, for the closures that read it after start-up.
 */
export function serviceFields(c: MergeReadContext, services: () => Services): Services {
  const { deps, now, input } = c;
  return {
    deps,
    now,
    connection: c.connection,
    syncer: c.syncer,
    platformFixes: c.platformFixes,
    fixer: c.fixer,
    deployFixes: c.deployFixes,
    unownedPrs: c.unownedPrs,
    mergeQueue: c.mergeQueue,
    fileLeases: c.fileLeases,
    freshBuilds: c.freshBuilds,
    dispatchNext: c.dispatchNext,
    wakeSoon: c.wakeSoon,
    ...tokenVerifiers(c),
    tracker: deps.tracker,
    service: c.service,
    runs: c.runs,
    projects: c.projects,
    digest: c.digest,
    notifyEmail: c.email,
    emailKeyInvalid: deps.emailKeyInvalid ?? false,
    // AI-558: the daily digest reads the inbox's sources through `services`, set below.
    dailyDigest: digestEmail(input.email, now, services),
    criticalNotices: criticalEmail(input.email, now, services, input.push),
    needsYouNotices: c.notices,
    quota: c.quota,
    ...planAndReviewFields(c),
    configProposals: c.configProposals,
    autopilot: c.autopilot,
    // AI-925 (ADR-0317): Do all on routine Needs-you groups, through Autopilot's own rules.
    doAll: c.doAll,
    autopilotTasks: c.autopilotTasks,
    autopilotDrafts: c.autopilotDrafts,
    autopilotLog: c.autopilotLog,
    configRevert: c.configRevert,
    routing: c.routing,
    milestoneService: c.milestoneService,
    readCache: c.readCache,
    chat: c.chat,
    snapshots: c.snapshots,
    verifying: c.verifying,
    verification: c.verification,
    tickets: c.tickets,
    costs: c.ticketCosts,
    estimates: c.estimates,
    onboarding: c.onboarding,
    ...baselineReads(c),
    baselineConfigs: c.baselineConfigs,
    settingsRetry: c.settingsRetry,
    catchUps: c.catchUps,
    baselineConfig: c.baselineConfig,
    ...boardReads(c),
    globalSpendCaps: c.globalSpendCaps,
    modelCatalog: c.modelCatalog,
    // AI-296: the board route and MCP `board` share one reader (cache and snapshots).
    board: c.board,
    roadmap: c.roadmap,
    whatsNew: c.whatsNew,
    releases: c.releases,
    releaseRequests: c.releaseRequests,
    waitingMerges: c.waitingMerges,
    // AI-518: read through the bumps, which start each group's bump ticket on its own.
    dependencyAlerts: c.inboxAlerts.starting,
    alertCounts: c.inboxAlerts.readOnly,
    // AI-558: the plain read, for the daily digest (a digest never starts bumps).
    dependencyAlertsReadOnly: c.inboxAlerts.readOnly,
    dependencyBumps: c.dependencyBumps,
    digestSummaries: c.digestSummaries,
    merges: c.merges,
    prWaits: c.prWaits,
    milestones: c.milestones,
    mergeHolds: c.mergeHolds,
    mergeQueues: c.mergeQueues,
    criticalBlockers: c.criticalBlockers,
    // AI-1176: MCP `run_log` reads an agent task's log through the connected code host.
    runLogs: c.host,
    publicUrl: deps.mcp?.publicUrl ?? null,
  };
}

/** The planning, docs and review services, as `Services` names them. */
function planAndReviewFields(c: MergeReadContext) {
  return {
    brief: c.brief,
    architecture: c.architecture,
    sections: c.sections,
    sectionEdits: c.sectionEdits,
    sectionChat: c.sectionChat,
    itemChat: c.itemChat,
    firstFill: c.firstFill,
    newWork: c.newWork,
    ideaReviews: c.ideaReviews,
    refineChat: c.refineChat,
    breakdowns: c.breakdowns,
    epicDrafts: c.epicDrafts,
    planChanges: c.planChanges,
    planChangeDrafts: c.planChangeDrafts,
    autoPlan: c.autoPlan,
    systemReviews: c.systemReviews,
    changeRecords: c.changeRecords,
    weeklyReviews: c.weeklyReviews,
    improve: c.improve,
    improveRunsPage: c.improveRunsPage,
    systemReviewsPage: c.systemReviewsPage,
    systemReviewAlerts: c.systemReviewAlerts,
    systemReviewSummaries: c.systemReviewSummaries,
    taskEvals: c.taskEvals,
    reviewDispatches: c.reviewDispatches,
  };
}
