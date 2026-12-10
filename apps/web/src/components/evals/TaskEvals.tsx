import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { TaskEvalCaseResult, TaskEvalRun } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { errorText, unwrap, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useLivePoll } from "@/lib/live";

/**
 * Task evals (AI-700, ADR-0245) on Settings → Models: start a run of the eval cases and read the
 * latest runs. Each case is a past ticket replayed as a real agent task on the subscription; the
 * run stops at the 80% quota reserve. MCP: `task_evals`, `start_task_evals`.
 */

export function useTaskEvals() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["task-evals"],
    queryFn: async () => unwrap(await api.GET("/api/task-evals")),
  });
}

const STATE_LABEL: Record<TaskEvalCaseResult["state"], string> = {
  waiting: "Waiting",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
};

const STATE_TONE: Record<TaskEvalCaseResult["state"], string> = {
  waiting: "text-muted-foreground",
  running: "text-foreground",
  passed: "text-success",
  failed: "text-destructive",
  skipped: "text-muted-foreground",
};

const RUN_LABEL: Record<TaskEvalRun["status"], string> = {
  running: "Running",
  finished: "Finished",
  stopped: "Stopped",
};

const button =
  "rounded-md border border-border bg-background px-3 py-1 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11";

/** One case's numbers in one line: model, turns, cost at API prices, and what stopped it. */
export function caseFacts(c: TaskEvalCaseResult): string {
  const parts: string[] = [];
  if (c.model) parts.push(c.effort ? `${c.model}, ${c.effort} effort` : c.model);
  if (c.turns !== null) parts.push(`${c.turns} turns`);
  if (c.costUsd !== null) parts.push(`~$${c.costUsd.toFixed(2)} at API prices`);
  if (c.capped) parts.push("hit its turn or time limit");
  if (c.blocked) parts.push("reported a blocker");
  return parts.join(" · ");
}

function CaseRow({ c }: { c: TaskEvalCaseResult }) {
  const facts = caseFacts(c);
  return (
    <li className="flex flex-col gap-0.5 px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className={`w-16 text-xs font-medium ${STATE_TONE[c.state]}`}>
          {STATE_LABEL[c.state]}
        </span>
        <span className="font-mono text-xs">{c.caseId}</span>
        <span className="text-xs text-muted-foreground">
          {c.step} · {c.ticketKey}
        </span>
        {c.runId && c.projectId && (
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: c.projectId, runId: c.runId }}
            className="text-xs underline"
          >
            Agent task
          </Link>
        )}
      </div>
      {facts && <p className="text-xs text-muted-foreground">{facts}</p>}
      {c.reason && <p className="text-xs">{c.reason}</p>}
    </li>
  );
}

/** The panel: Start eval run, and the latest runs, newest first. */
export function TaskEvalsSection() {
  const api = useApi();
  const queryClient = useQueryClient();
  const evals = useTaskEvals();
  const start = useMutation({
    mutationFn: async () => unwrap(await api.POST("/api/task-evals", { body: { cases: [] } })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["task-evals"] }),
  });
  if (evals.error)
    return (
      <QueryError error={evals.error} what="the task evals" onRetry={() => void evals.refetch()} />
    );
  if (!evals.data) return null;
  const runs = evals.data.runs;
  const inFlight = runs.some((r) => r.status === "running");
  return (
    <section aria-label="Task evals" className="space-y-2">
      <h3 className="text-sm font-medium">Task evals</h3>
      <p className="text-xs text-muted-foreground">
        Replays up to 5 past tickets as real build, refine and fix tasks at the commit each started
        from, one at a time, to compare models, effort and procedures. Subscription only: no money,
        and it stops at the 80% quota reserve. No pull request is opened. Cases live in{" "}
        <code>platform/evals/tasks/</code>.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={button}
          disabled={inFlight || start.isPending}
          onClick={() => start.mutate()}
        >
          {start.isPending ? "Starting…" : "Start eval run"}
        </button>
        {inFlight && (
          <span className="text-xs text-muted-foreground">A run is in flight; one at a time.</span>
        )}
        {start.error && (
          <span role="alert" className="text-xs text-destructive">
            {errorText(start.error)}
          </span>
        )}
      </div>
      {runs.length === 0 ? (
        <p className="text-xs text-muted-foreground">No eval run yet.</p>
      ) : (
        runs.map((run) => (
          <div
            key={run.id}
            role="group"
            aria-label={`Eval run of ${dateTime(run.createdAt)}`}
            className="rounded-md border border-border"
          >
            <p className="border-b border-border px-3 py-2 text-xs">
              <span className="font-medium">{RUN_LABEL[run.status]}</span> · {run.trigger} ·{" "}
              {dateTime(run.createdAt)} · {run.cases.filter((c) => c.state === "passed").length} of{" "}
              {run.cases.length} passed
              {run.stopReason && (
                <span className="block text-muted-foreground">{run.stopReason}</span>
              )}
            </p>
            <ul className="divide-y divide-border text-sm">
              {run.cases.map((c) => (
                <CaseRow key={c.caseId} c={c} />
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
