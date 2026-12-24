import type { EpicCardWait, FileLease, MergeQueueState, Project, Ticket } from "@andy/contracts";
import {
  epicChildren,
  epicLimit,
  epicTicketWait,
  queuePositions,
  type EpicTicketWait,
  type QueuePosition,
} from "@andy/domain";
import type { ToolDeps } from "./tool-deps";

/** The services a wait read uses. */
type WaitDeps = Pick<ToolDeps, "runs" | "mergeQueues">;

/** What every wait of a project is judged from, read once: leases, builds, merge queue places. */
interface WaitReads {
  leases: readonly FileLease[];
  /** Keys of the project's tickets with a build in flight. */
  building: readonly string[];
  places: Map<string, QueuePosition>;
}

async function readWaits(deps: WaitDeps, project: Project): Promise<WaitReads> {
  const [leases, inFlight, queues] = await Promise.all([
    deps.runs.heldLeases(project.id),
    deps.runs.inFlight(project.id),
    Promise.all(project.repos.map(async (repo) => (await deps.mergeQueues?.get(repo)) ?? null)),
  ]);
  return {
    leases,
    building: inFlight.flatMap((r) => (r.step === "build" && r.ticketKey ? [r.ticketKey] : [])),
    places: queuePositions(
      project.id,
      queues.filter((q): q is MergeQueueState => q !== null),
    ),
  };
}

function logFailed(what: string, err: unknown) {
  console.error(
    JSON.stringify({
      severity: "WARNING",
      message: `${what}: epic wait read failed`,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}

/** Each child's wait and queue place within one epic: the cap counts this epic's builds only. */
function waitsOf<C extends { id: string; key: string; openBlockers: string[] }>(
  project: Project,
  byId: ReadonlyMap<string, Ticket>,
  children: readonly C[],
  reads: WaitReads,
): Array<{ child: C; wait: EpicTicketWait | null; queue: QueuePosition | null }> {
  const keys = new Set(children.map((c) => c.key));
  const facts = {
    leases: reads.leases,
    building: reads.building.filter((k) => keys.has(k)),
    limit: epicLimit(project),
  };
  return children.map((c) => {
    const t = byId.get(c.id);
    return {
      child: c,
      wait: t ? epicTicketWait(t, c, facts) : null,
      queue: reads.places.get(c.key) ?? null,
    };
  });
}

/**
 * An epic's children with `wait` (blocker, lease or cap, and the ticket behind it) and `queue`
 * (its PR's place in the merge queue). A failed read costs those fields, never `status` (AI-860).
 */
export async function childrenWithWaits<
  C extends { id: string; key: string; stage: Ticket["stage"] },
>(
  deps: WaitDeps,
  project: Project | null,
  tickets: readonly Ticket[],
  children: Array<C & { openBlockers: string[] }>,
) {
  const none = children.map((c) => ({ ...c, state: c.stage, wait: null, queue: null }));
  if (!project) return none;
  try {
    const reads = await readWaits(deps, project);
    const byId = new Map(tickets.map((t) => [t.id, t]));
    return waitsOf(project, byId, children, reads).map(({ child, wait, queue }) => ({
      ...child,
      state: child.stage,
      wait,
      queue,
    }));
  } catch (err) {
    logFailed("status", err);
    return none;
  }
}

/**
 * The board's view (AI-861): every open epic's children that wait or are queued to merge. A failed
 * read leaves each Ready child waiting with no reason (the card says `unknown`) and no queue place.
 */
export async function epicCardWaits(
  deps: WaitDeps,
  project: Project,
  tickets: readonly Ticket[],
): Promise<EpicCardWait[]> {
  const epics = tickets.filter(
    (t) => t.type === "epic" && !t.archived && t.stage !== "done" && t.stage !== "cancelled",
  );
  const groups = epics.map((e) => epicChildren(e, tickets)).filter((c) => c.length > 0);
  if (groups.length === 0) return [];
  let reads: WaitReads | null = null;
  try {
    reads = await readWaits(deps, project);
  } catch (err) {
    logFailed("board", err);
  }
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const out: EpicCardWait[] = [];
  for (const children of groups) {
    const rows = reads
      ? waitsOf(project, byId, children, reads)
      : children.map((child) => ({
          child,
          wait: child.stage === "ready" ? { reason: null, by: null } : null,
          queue: null,
        }));
    for (const { child, wait, queue } of rows) {
      if ((!wait && !queue) || seen.has(child.key)) continue;
      seen.add(child.key);
      out.push({ ticketKey: child.key, wait, queue });
    }
  }
  return out;
}
