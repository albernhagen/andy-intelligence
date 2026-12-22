import type {
  PrOutcomeStore,
  Project,
  ProjectIdle,
  RunStore,
  StallDone,
  StallStore,
  StoredPrOutcome,
  Ticket,
} from "@andy/contracts";
import { stallsDone } from "@andy/contracts";
import { STALL_AFTER_MS, projectStall } from "./project-stall";

/**
 * The reads behind a project's last merge and idle reason (AI-1064), for the all-projects
 * Insights page. `projectStall` judges; this gathers its inputs under read caps (ADR-0028).
 */

/**
 * Merged PR records the all-projects read looks through for each project's last merge: one read,
 * newest first, shared by every project.
 */
export const MAX_LATEST_MERGES_READ = 500;

/** Runs that ended in the last 24 hours one project's stall check reads. */
export const MAX_STALL_RUNS_READ = 200;

/** What the stall check reads: runs, and merged PRs. */
export interface ProjectActivityReads {
  runs: Pick<RunStore, "listActive" | "listEndedBetween">;
  prs: Pick<PrOutcomeStore, "listLatestMerged">;
  /** AI-987: the stall check's records, for the open stall count; absent: not shown. */
  stalls?: Pick<StallStore, "listOpen">;
}

/**
 * One project's last merge, idle reason and whether it stalled. `merges` is the shared newest-first
 * read of every project's merged PRs; `tickets` the project's tickets, already read.
 */
export async function projectIdle(
  reads: ProjectActivityReads,
  project: Project,
  tickets: readonly Ticket[],
  merges: { outcomes: readonly StoredPrOutcome[]; complete: boolean },
  now: Date,
): Promise<ProjectIdle> {
  const since = new Date(now.getTime() - STALL_AFTER_MS).toISOString();
  const [active, ended, stalls] = await Promise.all([
    reads.runs.listActive(project.id),
    reads.runs.listEndedBetween(project.id, since, now.toISOString(), MAX_STALL_RUNS_READ),
    openStallsOf(reads, project.id),
  ]);
  const newestStart =
    [...active, ...ended.runs]
      .flatMap((r) => [r.createdAt, r.startedAt])
      .filter((at): at is string => at !== null)
      .sort()
      .at(-1) ?? null;
  // A capped read can't rule out a start in the day: count one, so a busy day never reads stalled.
  const lastTaskStartAt =
    ended.complete || (newestStart !== null && newestStart >= since)
      ? newestStart
      : now.toISOString();
  // Newest first, so the project's first record is its last merge.
  const lastMergeAt = merges.outcomes.find((o) => o.projectId === project.id)?.mergedAt ?? null;
  const readyTickets = tickets.filter(
    (t) => t.stage === "ready" && t.type !== "epic" && !t.archived,
  ).length;
  return {
    projectId: project.id,
    key: project.key,
    lastMergeAt,
    // A capped read that found none says how far back it reached, not that none ever merged.
    mergesReadBack:
      lastMergeAt === null && !merges.complete ? (merges.outcomes.at(-1)?.mergedAt ?? null) : null,
    readyTickets,
    openStalls: stalls?.openStalls ?? null,
    stallsDone: stalls?.stallsDone ?? [],
    ...projectStall({ project, readyTickets, lastTaskStartAt, lastMergeAt, now }),
  };
}

/**
 * The project's open stall count (AI-987) and what was done about each (AI-988), or null when
 * there is no store or the read failed.
 */
async function openStallsOf(
  reads: ProjectActivityReads,
  projectId: string,
): Promise<{ openStalls: number; stallsDone: StallDone[] } | null> {
  if (!reads.stalls) return null;
  try {
    const open = await reads.stalls.listOpen(projectId);
    return { openStalls: open.length, stallsDone: stallsDone(open) };
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "open stalls unreadable",
        component: "dashboard",
        projectId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}
