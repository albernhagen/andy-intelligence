import {
  READY_LIST_MAX,
  WorkTrackerError,
  compareRanks,
  type ReadyFilters,
  type ReadyList,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { attentionScore, startScore } from "./scores";
import { urgentFirst } from "./urgent";

/**
 * The ranked Ready list (AI-298): one read behind MCP `list_ready` and REST
 * `GET /api/projects/:id/ready`, so both return the same tickets in the same order.
 */

/** Whether a ticket has the scores the filters ask for (AI-298); the board's Ready lane uses it too (AI-343). */
export const matchesReadyFilters = (
  t: Pick<Ticket, "size" | "risk" | "confidence">,
  f: ReadyFilters,
) =>
  (!f.size || t.size === f.size) &&
  (!f.risk || t.risk === f.risk) &&
  (!f.confidence || t.confidence === f.confidence);

/**
 * Ready, unarchived tickets matching `filters`, in the build dispatcher's order: urgent first
 * (AI-1151), then rank; at most `READY_LIST_MAX`.
 */
export function rankReady(tickets: readonly Ticket[], filters: ReadyFilters): ReadyList {
  const found = urgentFirst(
    tickets
      .filter((t) => t.stage === "ready" && !t.archived && matchesReadyFilters(t, filters))
      .sort((a, b) => compareRanks(a.rank, b.rank)),
    (t) => t,
  );
  return {
    total: found.length,
    tickets: found.slice(0, READY_LIST_MAX).map((t) => ({
      key: t.key,
      title: t.title,
      type: t.type,
      urgent: t.urgent,
      score: startScore(t),
      size: t.size,
      sizeReason: t.sizeReason,
      risk: t.risk,
      riskReason: t.riskReason,
      confidence: t.confidence,
      confidenceReason: t.confidenceReason,
      productImpact: t.productImpact,
      productImpactReason: t.productImpactReason,
      architectureImpact: t.architectureImpact,
      architectureImpactReason: t.architectureImpactReason,
      ...attentionScore(t),
    })),
  };
}

/** The project's ranked Ready list; an unknown project is `not_found`. */
export async function readyList(
  tracker: Pick<WorkTracker, "getProject" | "listTickets">,
  projectId: string,
  filters: ReadyFilters,
): Promise<ReadyList> {
  if (!(await tracker.getProject(projectId))) {
    throw new WorkTrackerError("not_found", `project ${projectId.toUpperCase()} not found`);
  }
  return rankReady(
    await tracker.listTickets(projectId, { stage: "ready", archived: false }),
    filters,
  );
}
