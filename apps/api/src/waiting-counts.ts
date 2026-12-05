import type { EventActor } from "@andy/contracts";
import {
  NO_DEPENDENCY_ALERTS,
  waitingCounts,
  waitingEpicsToBreakDown,
  type RoadmapLike,
} from "@andy/domain";
import type { ToolDeps } from "./mcp/tools";

/**
 * Everything waiting on the viewer, read once for MCP `status`, `list_needs_me` and the board's
 * What's next (AI-539), counted by `waitingCounts` exactly as the web's header, side nav and inbox
 * heading count it: one per inbox row with an action. The sources are the services the app
 * already shares (the MCP tools' names); a missing one counts nothing.
 */
export type WaitingSources = Pick<
  ToolDeps,
  | "service"
  | "plans"
  | "breakdowns"
  | "milestoneInterview"
  | "milestoneReviews"
  | "dependencyAlerts"
  | "waitingMerges"
  | "configProposals"
> & { roadmap?: Pick<NonNullable<ToolDeps["roadmap"]>, "all"> };

/**
 * `canRead` leaves out milestone reviews and roadmaps of projects the viewer can't read.
 * `roadmaps`, when given, replaces the every-project roadmap read (a caller that already read
 * the one project it counts).
 */
export async function readWaiting(
  src: WaitingSources,
  actor: EventActor,
  canRead: (projectId: string) => Promise<boolean>,
  roadmaps?: readonly RoadmapLike[],
) {
  // The inbox first: it fills each project's ticket snapshot, which the merges read reuses.
  const inbox = await src.service.needsYou();
  const [
    projectPlans,
    epicBreakdowns,
    milestoneInterviews,
    allReviews,
    dependencyAlerts,
    waitingMerges,
    configProposals,
    readRoadmaps,
  ] = await Promise.all([
    src.plans ? src.plans.waiting() : [],
    src.breakdowns ? src.breakdowns.waiting() : [],
    src.milestoneInterview ? src.milestoneInterview.waiting(actor) : [],
    src.milestoneReviews ? src.milestoneReviews.waiting() : [],
    src.dependencyAlerts ? src.dependencyAlerts.read() : NO_DEPENDENCY_ALERTS,
    src.waitingMerges ? src.waitingMerges.read() : { merges: [], truncated: false },
    src.configProposals ? src.configProposals.listPending() : [],
    roadmaps ??
      (src.roadmap ? src.roadmap.all(canRead, { estimates: false }).then((r) => r.projects) : []),
  ]);
  const readable = await Promise.all(allReviews.map((w) => canRead(w.projectId)));
  const milestoneReviews = allReviews.filter((_, i) => readable[i]);
  // An epic with a drafted breakdown waiting is counted there, not under "to break down".
  const epicsToBreakDown = waitingEpicsToBreakDown(
    readRoadmaps,
    epicBreakdowns.map((b) => b.epicKey),
  );
  const counts = waitingCounts(inbox, {
    decisions: [...projectPlans, ...epicBreakdowns, ...milestoneInterviews, ...milestoneReviews],
    alerts: [...dependencyAlerts.groups, ...dependencyAlerts.problems],
    merges: waitingMerges.merges,
    configProposals,
    epicsToBreakDown,
  });
  return {
    inbox,
    projectPlans,
    epicBreakdowns,
    milestoneInterviews,
    milestoneReviews,
    dependencyAlerts,
    waitingMerges,
    configProposals,
    epicsToBreakDown,
    counts,
  };
}

/** The counts as MCP returns them: the total and each part (`byProject` keyed by project id). */
export function countsView(counts: Awaited<ReturnType<typeof readWaiting>>["counts"]) {
  return { ...counts, byProject: Object.fromEntries(counts.byProject) };
}
