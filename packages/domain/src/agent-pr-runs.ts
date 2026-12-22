import type { Project, Run, RunStore, Stage, Ticket, WorkTracker } from "@andy/contracts";

/**
 * Open agent PRs as the fix dispatcher sees them (AI-443, AI-974): each ticket in the given stages
 * with the succeeded build run that opened its PR, and all its runs. Split from `ci-fix-runs.ts`
 * (max-lines).
 */
export async function agentPrRuns(
  tracker: Pick<WorkTracker, "listTickets">,
  runStore: Pick<RunStore, "listForTicket">,
  project: Pick<Project, "id">,
  stages: Iterable<Stage>,
): Promise<{ run: Run; ticket: Ticket; runs: Run[] }[]> {
  const tickets = (
    await Promise.all([...stages].map((stage) => tracker.listTickets(project.id, { stage })))
  ).flat();
  const out: { run: Run; ticket: Ticket; runs: Run[] }[] = [];
  for (const ticket of tickets) {
    if (ticket.archived) continue;
    const runs = await runStore.listForTicket(project.id, ticket.id);
    const run = runs.find(
      (r) => r.step === "build" && r.status === "succeeded" && !!r.links.pullRequest,
    );
    if (run?.branch && run.outcome === null) out.push({ run, ticket, runs });
  }
  return out;
}

/** The PR number of a build run's PR link, or null. */
export function prNumberOf(run: Pick<Run, "links">): number | null {
  const n = Number(/\/pull\/(\d{1,9})$/.exec(run.links.pullRequest ?? "")?.[1]);
  return n > 0 ? n : null;
}

/** `count` items of `items` from `start`, wrapping around: a cap never starves the same ones. */
export function rotate<T>(items: readonly T[], start: number, count: number): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.min(count, items.length); i++) {
    const item = items[(start + i) % items.length];
    if (item !== undefined) out.push(item);
  }
  return out;
}
