import type { EventActor, WorkTracker } from "@andy/contracts";
import {
  autoPlannedProjectIds,
  can,
  inboxDecisions,
  sectionProposalRow,
  NO_DEPENDENCY_ALERTS,
  waitingCounts,
  waitingEpicsToBreakDown,
  withoutCovered,
  type InboxHandChecks,
  type InboxRollout,
  type RoadmapLike,
} from "@andy/domain";
import type { ToolDeps } from "./mcp/tool-deps";

/**
 * Everything waiting on the viewer, read once for MCP `status`, `list_needs_me` and the board's
 * What's next (AI-539), counted by `waitingCounts` exactly as the web's header, side nav and inbox
 * heading count it: one per inbox row with an action. The sources are the services the app
 * already shares (the MCP tools' names); a missing one counts nothing.
 */
export type WaitingSources = Pick<
  ToolDeps,
  | "service"
  | "breakdowns"
  | "planChanges"
  | "dependencyAlerts"
  | "alertCounts"
  | "waitingMerges"
  | "configProposals"
  | "systemReviewAlerts"
  | "criticalBlockers"
> & {
  roadmap?: Pick<NonNullable<ToolDeps["roadmap"]>, "all">;
  /** Projects' auto-plan state (AI-546): epics it drafts on its own aren't counted. */
  tracker?: Pick<WorkTracker, "listProjects">;
};

export interface WaitingOptions {
  /**
   * Read alerts through the security bumps, which may start due bump tickets (`list_needs_me`,
   * as the inbox does). Off: the plain alerts reader (`alertCounts`), so a count never writes
   * (MCP `status` and What's next are read-only).
   */
  startBumps?: boolean;
  /** Only this project's alerts, merges and config proposals: no other project's host reads. */
  projectId?: string;
  /** Replaces the every-project roadmap read (a caller that already read the one it counts). */
  roadmaps?: readonly RoadmapLike[];
}

/** `canRead` leaves out config proposals and roadmaps the viewer can't read. */
export async function readWaiting(
  src: WaitingSources,
  actor: EventActor,
  canRead: (projectId: string) => Promise<boolean>,
  { startBumps = false, projectId, roadmaps }: WaitingOptions = {},
) {
  const alerts = startBumps ? src.dependencyAlerts : src.alertCounts;
  // The inbox first: it fills each project's ticket snapshot, which the merges read reuses.
  const read = await src.service.needsYou();
  const [
    epicBreakdowns,
    allPlanChanges,
    dependencyAlerts,
    waitingMerges,
    allProposals,
    readRoadmaps,
    projects,
    allReviewAlerts,
  ] = await Promise.all([
    src.breakdowns ? src.breakdowns.waiting() : [],
    src.planChanges ? src.planChanges.waiting() : [],
    alerts ? alerts.read(projectId) : NO_DEPENDENCY_ALERTS,
    src.waitingMerges ? src.waitingMerges.read(projectId) : { merges: [], truncated: false },
    src.configProposals ? src.configProposals.listPending(projectId) : [],
    roadmaps ??
      (src.roadmap ? src.roadmap.all(canRead, { estimates: false }).then((r) => r.projects) : []),
    src.tracker ? src.tracker.listProjects() : [],
    src.systemReviewAlerts ? src.systemReviewAlerts.read(canRead) : [],
  ]);
  // AI-774: plan changes are owner-only, as on the web's inbox.
  const planChanges = allPlanChanges.filter((w) => can(actor, "edit_sections", w.projectId));
  // AI-778: one row per readable project with weekly-review section proposals.
  const readableProjects = await Promise.all(projects.map((p) => canRead(p.id)));
  const sectionProposals = projects
    .filter((p, i) => readableProjects[i] && (!projectId || p.id === projectId))
    .flatMap((p) => sectionProposalRow(p) ?? []);
  // AI-591: review rows, kept to the one project when the count is scoped.
  const systemReviewAlerts = allReviewAlerts.filter((a) => !projectId || a.projectId === projectId);
  // A global proposal (no project) is the owner's, as `list_config_changes` lists it.
  const proposalReadable = await Promise.all(
    allProposals.map((c) => (c.projectId === null ? Promise.resolve(true) : canRead(c.projectId))),
  );
  const configProposals = allProposals.filter((_, i) => proposalReadable[i]);
  // AI-901: a held repo whose fix PR waits for Andy is that PR's row, so merges are read first.
  const criticalBlockers = src.criticalBlockers
    ? await src.criticalBlockers.read(canRead, waitingMerges.merges, projectId)
    : [];
  // AI-1066: a ticket a project stalled row covers is that row's, not a row or count of its own.
  const inbox = withoutCovered(read, criticalBlockers);
  // An epic with a drafted breakdown waiting is counted there, not under "to break down"; one
  // auto-plan drafts on its own (AI-546) is no task at all.
  const epicsToBreakDown = waitingEpicsToBreakDown(
    readRoadmaps,
    epicBreakdowns.map((b) => b.epicKey),
    autoPlannedProjectIds(projects, new Date()),
  );
  const counts = waitingCounts(inbox, {
    decisions: [...epicBreakdowns, ...planChanges],
    alerts: [...dependencyAlerts.groups, ...dependencyAlerts.problems],
    reviews: systemReviewAlerts,
    merges: waitingMerges.merges,
    configProposals,
    epicsToBreakDown,
    blockers: criticalBlockers,
    sectionProposals,
  });
  return {
    inbox,
    epicBreakdowns,
    planChanges,
    dependencyAlerts,
    systemReviewAlerts,
    waitingMerges,
    configProposals,
    epicsToBreakDown,
    criticalBlockers,
    sectionProposals,
    counts,
  };
}

/** The counts as MCP returns them: the total and each part (`byProject` keyed by project id). */
export function countsView(counts: Awaited<ReturnType<typeof readWaiting>>["counts"]) {
  // AI-683: `byGroup` (and per project) are the inbox's group headings' numbers.
  return {
    ...counts,
    byProject: Object.fromEntries(counts.byProject),
    byProjectGroup: Object.fromEntries(counts.byProjectGroup),
    byProjectRoutine: Object.fromEntries(counts.byProjectRoutine),
  };
}

/**
 * A card's `rollout` as MCP `list_needs_me` returns it (AI-1058): each project with its ticket key
 * and why it waits; nothing when the card isn't a rollout row.
 */
export function rolloutView(rollout: InboxRollout | undefined) {
  if (!rollout) return {};
  const projects = rollout.projects.map((p) => ({
    projectId: p.projectId,
    ticket: p.ticketKey,
    cause: p.cause,
  }));
  return { rollout: { kind: rollout.kind, title: rollout.title, projects } };
}

/**
 * A card's `handChecks` as MCP `list_needs_me` returns it (AI-1511): each step's ticket, to move
 * to Done once tried; nothing when the card isn't a project's hand checks.
 */
export function handChecksView(handChecks: InboxHandChecks | undefined) {
  if (!handChecks) return {};
  const steps = handChecks.tickets.map((t) => ({
    ticket: t.key,
    title: t.title,
    step: t.needsYouReason?.kind === "system" ? t.needsYouReason.note : null,
  }));
  return { handChecks: { title: handChecks.title, steps } };
}

/**
 * The inbox's ranked decisions (AI-1052), as the inbox page shows them: MCP `list_needs_me` and
 * the daily digest email lead with these, from the same reads as the counts.
 */
export function decisionsOf(waiting: Awaited<ReturnType<typeof readWaiting>>) {
  return inboxDecisions({
    inbox: waiting.inbox,
    blockers: waiting.criticalBlockers,
    merges: waiting.waitingMerges.merges,
    breakdowns: waiting.epicBreakdowns,
    alertGroups: waiting.dependencyAlerts.groups,
    alertProblems: waiting.dependencyAlerts.problems,
    reviews: waiting.systemReviewAlerts,
    planChanges: waiting.planChanges,
    sectionProposals: waiting.sectionProposals,
    waitingBehind: waiting.inbox.waitingBehind,
    counts: waiting.counts,
  });
}
