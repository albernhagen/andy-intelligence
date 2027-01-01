import type { Project, Run, RunStore, Stage, Ticket, WorkTracker } from "@andy/contracts";
import { fixRunsOf } from "./fix-cap-note";
import { urgentFirst } from "./urgent";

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

/** A build run whose PR's fix waits, its ticket, and the head it waits on. */
export interface WaitingFix {
  run: Run;
  ticket: Ticket;
  headSha: string;
}

/**
 * Build runs whose PR has a fix waiting, per ticket in the given stages, and the head it waits on.
 * AI-831: also a PR whose newest fix run answered review findings on a head whose reviews haven't
 * been re-run yet.
 */
export async function waitingFixes(
  tracker: Pick<WorkTracker, "listTickets">,
  runStore: Pick<RunStore, "listForTicket">,
  project: Pick<Project, "id">,
  stages: Iterable<Stage>,
): Promise<WaitingFix[]> {
  const out: WaitingFix[] = [];
  for (const { run, ticket, runs } of await agentPrRuns(tracker, runStore, project, stages)) {
    if (run.prFix?.wantedHeadSha) {
      out.push({ run, ticket, headSha: run.prFix.wantedHeadSha });
      continue;
    }
    const newest = fixRunsOf(runs, run.id)[0];
    const answered =
      newest?.status === "succeeded" && newest.fixRun?.outcome === "answered"
        ? newest.fixRun.headSha
        : null;
    if (answered && run.prFix?.reviewRerunHeadSha !== answered) {
      out.push({ run, ticket, headSha: answered });
    }
  }
  return out;
}

/**
 * The waiting fixes one tick looks at, at most `max`: urgent tickets first (AI-1151), so their fix
 * takes a free slot before the others'; those waiting for main last (AI-1566), so a main that stays
 * red keeps no other fix from its look.
 */
export function dueFixes(waiting: readonly WaitingFix[], max: number): WaitingFix[] {
  const first = urgentFirst(waiting, (w) => w.ticket);
  const onMain = first.filter((w) => waitsForMain(w.run));
  return [...first.filter((w) => !waitsForMain(w.run)), ...onMain].slice(0, max);
}

/** AI-1566: the PR's fix waits for the default branch to be fixed (`main-red-hold.ts`). */
export const waitsForMain = (run: Pick<Run, "prFix">): boolean => run.prFix?.waiting === "main_red";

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
