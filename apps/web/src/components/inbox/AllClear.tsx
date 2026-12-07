import { useQueries } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InFlightRun } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";
import { useProjects } from "@/lib/queries";

/** Most runs the all-clear lists; the rest are counted. */
const SHOWN = 8;
/** Most projects it reads (one polled read each, ADR-0191); more are named, not read. */
export const ALL_CLEAR_PROJECTS = 10;

/**
 * The inbox's last state (AI-544): nothing waits on Andy, so it says what runs on its own, from
 * each project's in-flight view (ADR-0080). Mounted only when the queue is empty, so the reads
 * cost nothing while items wait.
 */
export function InboxAllClear({ projectId }: { projectId?: string }) {
  const api = useApi();
  const projects = useProjects();
  const all = projectId ? [projectId] : (projects.data ?? []).map((p) => p.id);
  const ids = all.slice(0, ALL_CLEAR_PROJECTS);
  const keyOf = (id: string) => projects.data?.find((p) => p.id === id)?.key ?? id.toUpperCase();
  const poll = useLivePoll<InFlightRun[]>("live", (runs) => runs.length > 0);
  const reads = useQueries({
    queries: ids.map((id) => ({
      ...poll,
      queryKey: ["in-flight", id],
      queryFn: async () =>
        unwrap(
          await api.GET("/api/projects/{projectId}/in-flight", {
            params: { path: { projectId: id } },
          }),
        ),
    })),
  });
  const runs = ids.flatMap((id, i) => (reads[i]?.data ?? []).map((run) => ({ id, run })));
  // Under All projects the ids come from the project list: until it loads nothing is known.
  const listPending = !projectId && projects.isPending;
  const loading = listPending || reads.some((r) => r.isPending);
  const failed = (!projectId && projects.isError) || reads.some((r) => r.isError);
  return (
    <section aria-label="All clear" className="space-y-3">
      <div>
        <h3 className="text-md font-medium">All clear</h3>
        <p className="text-muted-foreground">
          New questions, merges, plans and alerts land here and are picked for you.
        </p>
      </div>
      <div className="space-y-1">
        <h4 className="text-xs font-medium text-muted-foreground">
          Running on its own <span className="tabular-nums">{runs.length}</span>
        </h4>
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {loading
              ? "Checking…"
              : failed
                ? "Couldn't read what runs; the board shows each ticket's state."
                : "Nothing is running."}
          </p>
        ) : (
          <ul className="space-y-0.5 text-sm">
            {runs.slice(0, SHOWN).map(({ id, run }) => (
              <li key={run.runId} className="flex min-w-0 gap-2">
                {run.ticketKey ? (
                  <Link
                    to="/p/$projectId/t/$ticketRef"
                    params={{ projectId: id, ticketRef: run.ticketKey }}
                    className="shrink-0 font-mono text-xs text-muted-foreground hover:underline"
                  >
                    {run.ticketKey}
                  </Link>
                ) : (
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {keyOf(id)}
                  </span>
                )}
                <span className="truncate">{run.ticketTitle ?? run.step}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {run.step} · {run.status}
                </span>
              </li>
            ))}
            {runs.length > SHOWN && (
              <li className="text-xs text-muted-foreground">
                {runs.length - SHOWN} more on the board
              </li>
            )}
          </ul>
        )}
        {all.length > ids.length && (
          <p className="text-xs text-muted-foreground">
            Read for the first {ids.length} of {all.length} projects; open a project's inbox for the
            rest.
          </p>
        )}
      </div>
    </section>
  );
}
