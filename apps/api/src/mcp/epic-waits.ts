import type { MergeQueueState, Project, Ticket } from "@andy/contracts";
import { epicLimit, epicTicketWait, queuePositions, type EpicWaitFacts } from "@andy/domain";
import type { ToolDeps } from "./tools";

/** The most repos whose merge queue is read for one epic (ADR-0028). */
const MAX_QUEUE_REPOS = 5;

/**
 * An epic's children with `wait` (blocker, lease or cap, and the ticket behind it) and `queue`
 * (its PR's place in the merge queue). A failed read costs those fields, never `status` (AI-860).
 */
export async function childrenWithWaits<
  C extends { id: string; key: string; stage: Ticket["stage"] },
>(
  deps: ToolDeps,
  project: Project | null,
  tickets: readonly Ticket[],
  children: Array<C & { openBlockers: string[] }>,
) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const none = children.map((c) => ({ ...c, state: c.stage, wait: null, queue: null }));
  if (!project) return none;
  try {
    const keys = new Set(children.map((c) => c.key));
    const [leases, inFlight, queues] = await Promise.all([
      deps.runs.heldLeases(project.id),
      deps.runs.inFlight(project.id),
      Promise.all(
        project.repos
          .slice(0, MAX_QUEUE_REPOS)
          .map(async (repo) => (await deps.mergeQueues?.get(repo)) ?? null),
      ),
    ]);
    const facts: EpicWaitFacts = {
      leases,
      building: inFlight.flatMap((r) =>
        r.step === "build" && r.ticketKey && keys.has(r.ticketKey) ? [r.ticketKey] : [],
      ),
      limit: epicLimit(project),
    };
    const places = queuePositions(
      project.id,
      queues.filter((q): q is MergeQueueState => q !== null),
    );
    return children.map((c) => {
      const t = byId.get(c.id);
      return {
        ...c,
        state: c.stage,
        wait: t ? epicTicketWait(t, c, facts) : null,
        queue: places.get(c.key) ?? null,
      };
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        severity: "WARNING",
        message: "status: epic wait read failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return none;
  }
}
