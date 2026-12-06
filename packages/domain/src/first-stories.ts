/** The parts of one project's roadmap this reads (the API's `ProjectRoadmap`). */
export interface RoadmapLike {
  projectId: string;
  milestones: { id: string; name: string; status: string; done: boolean; epicKeys: string[] }[];
  epics: { key: string; title: string; stage: string; progress: { total: number } }[];
}

/**
 * From an approved plan to the first stories (AI-430). Approving milestones creates epics, not
 * stories, so the board stays empty until Andy drafts tickets on an epic. This finds where he
 * does that next: the first approved, unfinished milestone with an epic that has no tickets.
 * Pure, so the board, the inbox and their tests read the same answer.
 */

export interface EpicToBreakDown {
  projectId: string;
  key: string;
  title: string;
  milestoneId: string;
  milestoneName: string;
}

export type FirstStoriesStep =
  { kind: "approve"; milestones: number } | { kind: "break_down"; epics: EpicToBreakDown[] } | null;

/** Epics with no tickets in the first approved, unfinished milestone that has any; else []. */
export function epicsToBreakDown(r: RoadmapLike): EpicToBreakDown[] {
  const byKey = new Map(r.epics.map((e) => [e.key, e]));
  for (const m of r.milestones) {
    if (m.status !== "approved" || m.done) continue;
    const empty = m.epicKeys
      .map((k) => byKey.get(k))
      .filter((e) => e !== undefined)
      .filter((e) => e.progress.total === 0 && e.stage !== "done" && e.stage !== "cancelled");
    if (empty.length > 0) {
      return empty.map((e) => ({
        projectId: r.projectId,
        key: e.key,
        title: e.title,
        milestoneId: m.id,
        milestoneName: m.name,
      }));
    }
  }
  return [];
}

/**
 * No epic has a ticket yet: the project is still on its way to its first stories. Needs-you lists
 * epics to break down only then, so an established project's empty epic (a placeholder, or one
 * left empty on purpose) never keeps the inbox from clearing.
 */
export function hasNoStories(r: RoadmapLike): boolean {
  return r.epics.every((e) => e.progress.total === 0);
}

/**
 * What gets a project its first stories: break an epic down, or approve a milestone first when
 * none is approved. Null when the roadmap has no milestones, or nothing is waiting.
 */
export function firstStoriesStep(r: RoadmapLike): FirstStoriesStep {
  const epics = epicsToBreakDown(r);
  if (epics.length > 0) return { kind: "break_down", epics };
  const waiting = r.milestones.filter((m) => m.status === "not_reviewed").length;
  const approved = r.milestones.some((m) => m.status === "approved");
  return !approved && waiting > 0 ? { kind: "approve", milestones: waiting } : null;
}

/**
 * The inbox's "Epics to break down" rows (AI-430) across roadmaps: only projects with no stories
 * yet, leaving out epics whose drafted breakdown already waits (listed there instead) and projects
 * auto-plan drafts on its own (AI-546, `autoPlannedProjectIds`). The inbox and every Needs-you
 * count read this one answer (AI-539).
 */
export function waitingEpicsToBreakDown(
  roadmaps: readonly RoadmapLike[],
  drafted: readonly string[] = [],
  autoPlanned: ReadonlySet<string> = new Set(),
): EpicToBreakDown[] {
  const skip = new Set(drafted);
  return roadmaps
    .filter((r) => !autoPlanned.has(r.projectId))
    .filter(hasNoStories)
    .flatMap((r) => epicsToBreakDown(r))
    .filter((e) => !skip.has(e.key));
}
