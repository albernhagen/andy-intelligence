import {
  stallLinesOf,
  type PrOutcomeStore,
  type Project,
  type ProjectIdle,
  type Run,
  type RunStore,
  type StallStore,
  type StoredPrOutcome,
  type Ticket,
} from "@andy/contracts";
import { wasDispatched } from "./dispatch-caps";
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

/** Merged PR records, of every project, `projectMoved` reads for the last 24 hours (AI-1460). */
export const MAX_STALL_MERGES_READ = 200;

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
  const [active, ended, open] = await Promise.all([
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
    openStalls: open ? open.length : null,
    stalls: open ? stallLinesOf(open) : [],
    ...projectStall({ project, readyTickets, lastTaskStartAt, lastMergeAt, now }),
  };
}

/**
 * AI-1460: whether an agent task started or a PR merged in the project in the last 24 hours, so one
 * stuck PR isn't told as the whole project stopping. Reads stop at the first sign of work; a
 * capped read can't rule work out, so it counts as work.
 */
export async function projectMoved(
  reads: {
    runs: ProjectActivityReads["runs"];
    prs: Pick<PrOutcomeStore, "listMergedBetween"> | null;
  },
  projectId: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - STALL_AFTER_MS).toISOString();
  const to = now.toISOString();
  // A task that never reached the executor started nothing.
  const started = (r: Run) => wasDispatched(r) && (r.createdAt ?? "") >= since;
  if ((await reads.runs.listActive(projectId)).some(started)) return true;
  const ended = await reads.runs.listEndedBetween(projectId, since, to, MAX_STALL_RUNS_READ);
  if (ended.runs.some(started) || !ended.complete) return true;
  if (!reads.prs) return false;
  const merged = await reads.prs.listMergedBetween(projectId, since, to, MAX_STALL_MERGES_READ);
  return merged.outcomes.length > 0 || !merged.complete;
}

/** The project's open stalls (AI-987), or null when there is no store or the read failed. */
async function openStallsOf(reads: ProjectActivityReads, projectId: string) {
  if (!reads.stalls) return null;
  try {
    return await reads.stalls.listOpen(projectId);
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
