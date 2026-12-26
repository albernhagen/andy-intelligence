import type { Project, ProjectPriority, Run } from "@andy/contracts";
import { waitsForSlot } from "./dispatch-caps";

/** Other projects one run's end may dispatch before its own (ADR-0028: every fan-out capped). */
export const MAX_PROJECTS_WOKEN_PER_RUN_END = 10;

/**
 * The longest a project with Ready work waits on a cap across projects before it goes first,
 * whatever its priority (AI-1061, ADR-0603). Measured from `lastDispatch.at`, which a start resets.
 */
export const MAX_SLOT_WAIT_MS = 30 * 60_000;

/** What the order reads of a project; a project with no priority stored is normal (AI-1061). */
export type OrderedProject = Pick<Project, "id" | "lastDispatch"> &
  Partial<Pick<Project, "dispatchPriority">>;

const PRIORITY_RANK: Record<ProjectPriority, number> = { high: 0, normal: 1, low: 2 };

/**
 * Projects in the order a freed slot is offered to them (AI-91, AI-1061, ADR-0603):
 *
 * 1. Projects idle on a cap across projects (`waitsForSlot`) for longer than `MAX_SLOT_WAIT_MS`,
 *    longest wait first, so a low priority never waits forever.
 * 2. The other projects idle on such a cap: high, then normal, then low priority; inside one
 *    priority the longest wait first (`lastDispatch.at`, the decision's start).
 * 3. Every other project, by priority, then least recent decision first (none counts as oldest).
 *    A sync or a refine waiting on the global cap is not recorded on `lastDispatch`, so it has no
 *    guaranteed place: a build waiter takes the slot before it, and it gets a turn only here.
 *
 * A project that starts a run records a fresh `at` and so goes behind the others of its priority
 * next time: slots go round robin between projects of one priority that all have work.
 */
export function slotOrder<P extends OrderedProject>(projects: readonly P[], now: Date): P[] {
  const since = (p: OrderedProject) => p.lastDispatch?.at ?? "";
  const group = (p: OrderedProject) => {
    if (!waitsForSlot(p.lastDispatch?.decision)) return 2;
    return now.getTime() - Date.parse(since(p)) > MAX_SLOT_WAIT_MS ? 0 : 1;
  };
  const rank = (p: OrderedProject) =>
    group(p) === 0 ? 0 : PRIORITY_RANK[p.dispatchPriority ?? "normal"];
  return [...projects].sort(
    (a, b) => group(a) - group(b) || rank(a) - rank(b) || since(a).localeCompare(since(b)),
  );
}

/**
 * The order projects are woken in when a run ends and frees a global slot (ADR-0079, AI-91):
 * the others in `slotOrder`, then the project whose run ended, last, so it can't refill the slot
 * before them. Pure: the API lists the projects and dispatches each in turn.
 */
export function dispatchOrder(
  projects: readonly OrderedProject[],
  freedBy: string,
  now: Date,
): string[] {
  const others = projects.filter((p) => p.id !== freedBy);
  return [...slotOrder(others, now).map((p) => p.id), freedBy];
}

export interface RunEndWake {
  /** The project whose run just ended. */
  freedBy: string;
  listProjects: () => Promise<readonly OrderedProject[]>;
  /** The clock the starvation bound (`MAX_SLOT_WAIT_MS`) is read against. */
  now: () => Date;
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
  const others = dispatchOrder(await wake.listProjects(), wake.freedBy, wake.now()).slice(0, -1);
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
