import type { AppDeps } from "./app";
import { sharedDeps, wrapStores } from "./services-stores";
import { spendServices } from "./services-spend";
import { runServices, taskResults, weeklyTasks } from "./services-runs";
import { dispatchServices, mergeServices } from "./services-dispatch";
import { evalsAndVerification, ticketServices } from "./services-tickets";
import { projectServices } from "./services-projects";
import { docServices, planServices } from "./services-plan";
import { configServices, reviewServices } from "./services-reviews";
import { projectReads, releaseServices } from "./services-releases";
import { autopilotServices } from "./services-autopilot";
import {
  baselineReads,
  boardReads,
  mergeReads,
  tokenVerifiers,
  type MergeReadContext,
} from "./services-readers";
import { criticalEmail, digestEmail } from "./services-digest";
import { need, type Services } from "./services-types";

export { PLATFORM_PROJECT_ID, type RouteModule, type Services } from "./services-types";
export { ALL_PROJECTS_WRITES, METERED_READS, NOT_SHOWN_WRITES } from "./services-meter";

/**
 * Builds every service once per app. Each phase below takes what the phases before it built
 * and adds its own, in the order the services have always been built: the store wrappers first
 * (`services-stores.ts`), then runs and dispatch, tickets, projects, plans, reviews, releases,
 * Autopilot and the readers. A closure that calls a service built later reads it from `late`
 * (`LateServices`), set where that service is built.
 */
export function createServices(raw: AppDeps): Services {
  const stores = wrapStores(raw);
  const base = { ...stores, ...sharedDeps(stores.deps) };
  const spend = { ...base, ...spendServices(base) };
  const results = { ...spend, ...taskResults(spend) };
  const weekly = { ...results, ...weeklyTasks(results) };
  const ran = { ...weekly, ...runServices(weekly) };
  const merged = { ...ran, ...mergeServices(ran) };
  const dispatched = { ...merged, ...dispatchServices(merged) };
  const ticketed = { ...dispatched, ...ticketServices(dispatched) };
  const verified = { ...ticketed, ...evalsAndVerification(ticketed) };
  const projected = { ...verified, ...projectServices(verified) };
  const documented = { ...projected, ...docServices(projected) };
  const planned = { ...documented, ...planServices(documented) };
  const reviewed = { ...planned, ...reviewServices(planned) };
  const configured = { ...reviewed, ...configServices(reviewed) };
  const released = { ...configured, ...releaseServices(configured) };
  const read = { ...released, ...projectReads(released) };
  const piloted = { ...read, ...autopilotServices(read) };
  const c = { ...piloted, ...mergeReads(piloted) };
  const { deps, now, input, late } = c;
  const services = (): Services => need(late.services, "the services");
  const built: Services = {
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
    criticalNotices: criticalEmail(input.email, now, services),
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
    dependencyAlerts: c.dependencyBumps ?? c.alertsReader,
    alertCounts: c.alertsReader,
    // AI-558: the plain read, for the daily digest (a digest never starts bumps).
    dependencyAlertsReadOnly: c.alertsReader,
    dependencyBumps: c.dependencyBumps,
    digestSummaries: c.digestSummaries,
    merges: c.merges,
    prWaits: c.prWaits,
    milestones: c.milestones,
    mergeHolds: c.mergeHolds,
    mergeQueues: c.mergeQueues,
    criticalBlockers: c.criticalBlockers,
    publicUrl: deps.mcp?.publicUrl ?? null,
  };
  late.services = built;
  // AI-558: queue the next digest at start (deduped per time; never throws).
  void built.dailyDigest?.ensureScheduled();
  // AI-901: the blocker sweep queues itself every 15 minutes from here on.
  void built.criticalNotices?.ensureScheduled();
  return built;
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
  };
}
