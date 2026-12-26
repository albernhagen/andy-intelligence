import {
  EmailNotifications,
  NeedsYouNotices,
  NeedsYouPushes,
  notifyOnNeedsYou,
  syncEpicStages,
  ProjectReadCache,
  TicketSnapshots,
  listFromSnapshots,
  ProjectTickets,
  BoardReader,
  bumpAllOnWrite,
  bumpOnWrite,
  recordCostsOnRunEnd,
  recordDaysOnRunEnd,
  DashboardRunDays,
  TicketCosts,
} from "@andy/domain";
import {
  InMemoryTicketCostStore,
  InMemoryDashboardDayStore,
  type ProjectVersions,
  type Ticket,
} from "@andy/contracts";
import type { AppDeps } from "../app";
import { ConnectedCodeHost, GitHubConnection, gitHubCodeHost } from "../github/connection";
import { ALL_PROJECTS_WRITES, metered } from "./meter";
import { lateServices } from "./types";

/**
 * The app's stores, wrapped in the order `createServices` has always used: read metering, the
 * Needs-you push and email hook, cost and dashboard-day recording, the project version bumps,
 * then the epic-stage sync. The ticket snapshots and board reader sit on top.
 */
export function wrapStores(raw: AppDeps) {
  const input = metered(raw);
  const late = lateServices();
  const { email, notices } = needsYouNotices(input);
  const notified = notices
    ? { ...input, tracker: notifyOnNeedsYou(input.tracker, (t) => notices.ticketNeedsYou(t)) }
    : input;
  // AI-222: every write bumps its project's counter, so cached board and list reads stay fresh.
  // AI-455: each write that ends a ticket's agent task rewrites the ticket's stored cost
  // totals, before the bump below, so a reader woken by the bump sees them.
  const ticketCosts = new TicketCosts(
    notified.ticketCosts ?? new InMemoryTicketCostStore(),
    notified.runs,
  );
  // AI-624: each write that ends a task, or changes an ended task's figures, rewrites its day's
  // stored dashboard figures. Sizes come through the ticket snapshots, set up further down.
  const ticketsFor: { list: (projectId: string) => Promise<readonly Ticket[]> } = {
    list: (projectId) => notified.tracker.listTickets(projectId),
  };
  const dashboardDays = new DashboardRunDays(
    notified.dashboardDays ?? new InMemoryDashboardDayStore(),
    notified.runs,
    (projectId) => ticketsFor.list(projectId),
    undefined,
    notified.prOutcomes ?? null,
  );
  const costed = {
    ...notified,
    runs: recordDaysOnRunEnd(recordCostsOnRunEnd(notified.runs, ticketCosts), dashboardDays),
  };
  const versions = costed.projectVersions;
  const bumped = versions ? bumpAll(costed, versions) : costed;
  // ADR-0164: every ticket write keeps its epic's stage in step; the epic's write bumps too.
  // AI-865: a sync that still fails after its retries is Autopilot's to press once (set later).
  // AI-857 (ADR-0352): an epic whose last ticket merged starts the integrator (set later).
  const synced = {
    ...bumped,
    tracker: syncEpicStages(bumped.tracker, undefined, {
      onFlagged: async (projectId, epicId) => {
        await late.epicSyncPress?.(projectId, epicId);
      },
      onAllMerged: async (epic) => {
        await late.epicMergedStart?.(epic);
      },
    }),
  };
  const readCache = versions ? new ProjectReadCache(versions) : null;
  // AI-317: the board and ticket list refresh from changed tickets, not the whole project.
  // AI-903: a new instance starts from the stored snapshots instead of reading every ticket.
  const snapshots = readCache
    ? new TicketSnapshots(synced.tracker, Date.now, input.ticketSnapshots ?? null)
    : null;
  // AI-318: the readers that need every ticket read them through the same snapshots.
  const tickets = new ProjectTickets(synced.tracker, versions ?? null, snapshots);
  ticketsFor.list = (projectId) => tickets.list(projectId);
  // AI-813: every other reader's full ticket lists come from the same snapshots too.
  const deps = snapshots
    ? { ...synced, tracker: listFromSnapshots(synced.tracker, tickets) }
    : synced;
  // Board reads served through the read cache: board polls, work lists and roadmaps (ADR-0126).
  const board = new BoardReader(synced.tracker, deps.runs, readCache, snapshots, ticketCosts);
  return {
    input,
    late,
    email,
    notices,
    notified,
    ticketCosts,
    dashboardDays,
    synced,
    readCache,
    snapshots,
    tickets,
    deps,
    board,
  };
}

/**
 * AI-77: with email configured, every service writes through the tracker's Needs-you hook.
 * AI-793: with push configured, a Needs-you item is pushed; the per-item email goes only when no
 * device has push working.
 */
function needsYouNotices(input: AppDeps) {
  const email = input.email
    ? new EmailNotifications({ tracker: input.tracker, ...input.email })
    : null;
  const push = input.push
    ? new NeedsYouPushes({
        sender: input.push.sender,
        store: input.push.store,
        appUrl: input.push.appUrl,
        ...(input.push.now ? { now: input.push.now } : {}),
      })
    : null;
  const notices = email || push ? new NeedsYouNotices(input.tracker, push, email) : null;
  return { email, notices };
}

/**
 * AI-708: the tracker and runs, and the other stores the cached roadmap and config-change list
 * read, move the all-projects counter on each write.
 */
function bumpAll(costed: AppDeps, versions: ProjectVersions): AppDeps {
  return {
    ...costed,
    ...bumpOnWrite(costed.tracker, costed.runs, versions),
    milestones:
      costed.milestones &&
      bumpAllOnWrite(costed.milestones, ALL_PROJECTS_WRITES.milestones, versions),
    epicBreakdowns:
      costed.epicBreakdowns &&
      bumpAllOnWrite(costed.epicBreakdowns, ALL_PROJECTS_WRITES.epicBreakdowns, versions),
    configChanges:
      costed.configChanges &&
      bumpAllOnWrite(costed.configChanges, ALL_PROJECTS_WRITES.configChanges, versions),
  };
}

/**
 * The values most services take, read once from the wrapped deps: the clock, the GitHub App
 * connection and its code host (stateless, so one instance serves every service), the watchdog
 * queue and the optional stores.
 */
export function sharedDeps(deps: AppDeps) {
  const github = deps.github;
  const now = github?.now ?? (() => new Date());
  const connection = github
    ? new GitHubConnection(github.connections, github.codeHostFor ?? gitHubCodeHost, () =>
        now().getTime(),
      )
    : null;
  const origin = originOf(deps);
  return {
    github,
    now,
    connection,
    host: connection ? new ConnectedCodeHost(connection) : null,
    queue: deps.watchdog?.queue ?? null,
    quotaStore: deps.quota ?? null,
    milestones: deps.milestones ?? null,
    configChanges: deps.configChanges ?? null,
    routingStore: deps.routing ?? null,
    origin,
    appUrl: origin ?? "http://localhost",
  };
}

/** The app's https origin for links in tickets and checks; null when it has none. */
function originOf(deps: AppDeps): string | null {
  return deps.email?.appUrl ?? (deps.publicHost ? `https://${deps.publicHost}` : null);
}
