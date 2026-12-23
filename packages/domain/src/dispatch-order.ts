import type { Project, Run } from "@andy/contracts";
import { waitsForSlot } from "./dispatch-caps";

/** Other projects one run's end may dispatch before its own (ADR-0028: every fan-out capped). */
export const MAX_PROJECTS_WOKEN_PER_RUN_END = 10;

/**
 * The order projects are woken in when a run ends and frees a global slot (ADR-0079, AI-91).
 * Pure: the API lists the projects and dispatches each in turn.
 *
 * 1. Projects idle on `global_cap`, longest wait first (`lastDispatch.at`, the decision's start).
 * 2. Every other project, least recent decision first (none yet counts as oldest). A sync or a
 *    refine waiting on the global cap is not recorded on `lastDispatch`, so it has no guaranteed
 *    place: a build waiter takes the slot before it, and it gets a turn only in this group.
 * 3. The project whose run ended, last, so it can't refill the slot before the others.
 *
 * A project that starts a run records a fresh `at` and so goes behind the others next time:
 * slots alternate between projects that all have work.
 */
export function dispatchOrder(
  projects: readonly Pick<Project, "id" | "lastDispatch">[],
  freedBy: string,
): string[] {
  const others = projects.filter((p) => p.id !== freedBy);
  const waiting = (p: Pick<Project, "lastDispatch">) =>
    waitsForSlot(p.lastDispatch?.decision) ? 0 : 1;
  const since = (p: Pick<Project, "lastDispatch">) => p.lastDispatch?.at ?? "";
  const ordered = [...others].sort(
    (a, b) => waiting(a) - waiting(b) || since(a).localeCompare(since(b)),
  );
  return [...ordered.map((p) => p.id), freedBy];
}

export interface RunEndWake {
  /** The project whose run just ended. */
  freedBy: string;
  listProjects: () => Promise<readonly Pick<Project, "id" | "lastDispatch">[]>;
  /** Runs in flight across all projects, now. */
  globalActive: () => Promise<number>;
  /**
   * The cap across projects at the freeing project's quota level (AI-722: `globalCap`). Only a
   * hint for how far to walk: each woken project's own check (`mayDispatch`, `RunService.start`)
   * applies its own cap, so a project whose routing reads lower just declines the slot.
   */
  globalCap: () => Promise<number>;
  /** Dispatches one project; `wakeWaiters` asks it to wake build waiters itself. Never throws. */
  dispatch: (projectId: string, wakeWaiters: boolean) => Promise<void>;
}

/**
 * Hands the slot a run's end freed to the other projects in `dispatchOrder`, then dispatches the
 * freeing project (AI-91). Bounded: others are woken only when the global cap was full before
 * this end (otherwise none could be waiting on it), the walk stops once the cap is full again,
 * and at most `MAX_PROJECTS_WOKEN_PER_RUN_END` are tried. Returns the other projects woken.
 * Below a full cap, waiters on the warn cap (AI-92: one task in flight) are reached only through
 * `dispatch(freedBy, true)`, which wakes `waitsForSlot` projects first (`wakeGlobalCapWaiters`).
 */
export async function wakeAfterRunEnd(wake: RunEndWake): Promise<string[]> {
  const woken: string[] = [];
  const cap = await wake.globalCap();
  if ((await wake.globalActive()) < cap - 1) {
    await wake.dispatch(wake.freedBy, true);
    return woken;
  }
  const others = dispatchOrder(await wake.listProjects(), wake.freedBy).slice(0, -1);
  for (const id of others.slice(0, MAX_PROJECTS_WOKEN_PER_RUN_END)) {
    if ((await wake.globalActive()) >= cap) break;
    await wake.dispatch(id, false);
    woken.push(id);
  }
  await wake.dispatch(wake.freedBy, false);
  return woken;
}

/** What `startNextAgentTask` needs from the refine and build dispatchers. */
export interface AgentTaskDispatchers {
  refiner: { next(projectId: string, opts?: { urgentOnly?: boolean }): Promise<Run | null> };
  builder: { next(projectId: string): Promise<Run | null> };
}

/**
 * The refine and build part of one dispatch event, in order (AI-1151, ADR-0517):
 * 1. An urgent Up-next ticket's refine, so it takes a free slot before any other ticket's build.
 * 2. The next build; the build dispatcher puts urgent Ready tickets first itself. It runs even
 *    when step 1 started, so a second free slot still goes to a build.
 * 3. Any other refine, only when neither started.
 * Returns the first run started, or null. Both dispatchers' `next` never throw.
 */
export async function startNextAgentTask(
  projectId: string,
  { refiner, builder }: AgentTaskDispatchers,
): Promise<Run | null> {
  const urgentRefine = await refiner.next(projectId, { urgentOnly: true });
  const built = await builder.next(projectId);
  return urgentRefine ?? built ?? (await refiner.next(projectId));
}
