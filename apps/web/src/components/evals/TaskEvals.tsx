import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  TASK_EVAL_LIMITS,
  type TaskEvalCandidate,
  type TaskEvalCaseResult,
  type TaskEvalRun,
  type TaskEvalVerdict,
} from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { unwrap, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useLivePoll } from "@/lib/live";
import { ActionButton } from "@/components/ui/action-button";
import { ComparisonForm, ComparisonTable } from "./TaskEvalComparison";

/**
 * Task evals (AI-700, ADR-0245) on Settings → Default models: start a run of the eval cases and read the
 * latest runs. Each case is a past ticket replayed as a real agent task on the subscription; the
 * run stops at the 80% quota reserve. MCP: `task_evals`, `start_task_evals`. AI-701: each case
 * shows its grades (the check that failed, criteria met), and a finished run its verdict against
 * main's last run on the same models and effort levels (AI-882), and the platform commit it ran.
 * AI-883: an optional branch of the platform repo runs the cases with that branch's procedures.
 * AI-1194: comparisons of model and effort configurations (`TaskEvalComparison.tsx`).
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

const input =
  "h-7 w-56 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-50 max-sm:h-11 max-sm:text-base";

const button =
  "rounded-md border border-border bg-background px-3 py-1 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11";

/** One case's numbers in one line: model, turns, cost at API prices, and what stopped it. */
export function caseFacts(c: TaskEvalCaseResult): string {
  const parts: string[] = [];
  // AI-1422: the exact version once the case ended; the family name until then, and on old runs.
  const model = c.modelVersion ?? c.model;
  if (model) parts.push(c.effort ? `${model}, ${c.effort} effort` : model);
  if (c.turns !== null) parts.push(`${c.turns} turns`);
  if (c.costUsd !== null) parts.push(`~$${c.costUsd.toFixed(2)} at API prices`);
  if (c.capped) parts.push("hit its turn or time limit");
  if (c.blocked) parts.push("reported a blocker");
  if (c.criteriaTotal !== null && c.criteriaMet !== null) {
    parts.push(`${c.criteriaMet} of ${c.criteriaTotal} criteria met`);
  }
  if (c.failedCheck) parts.push(`failed check: ${c.failedCheck}`);
  return parts.join(" · ");
}

const VERDICT_LABEL: Record<TaskEvalVerdict["state"], string> = {
  passed: "Held up against main's last run",
  failed: "Worse than main's last run",
  no_baseline: "No main run on these models and effort levels yet",
};

const VERDICT_TONE: Record<TaskEvalVerdict["state"], string> = {
  passed: "text-success",
  failed: "text-destructive",
  no_baseline: "text-muted-foreground",
};

const perPassed = (n: number | null) =>
  n === null ? "no case passed" : `~$${n.toFixed(2)} per passed case`;

/** A finished run's verdict in one line: pass rate and cost per passed case, then main's last run's. */
export function verdictLine(v: TaskEvalVerdict): string {
  const now = `${v.passRate}% passed · ${perPassed(v.costPerCompletedUsd)}`;
  if (v.baselinePassRate === null) return now;
  return `${now} (main's last run: ${v.baselinePassRate}% passed · ${perPassed(v.baselineCostPerCompletedUsd)})`;
}

/**
 * AI-882: the platform commit the run's agent tool and procedures ran with, and whether it ran on
 * main, on a pull request (merged or not), or with a branch's procedures (AI-883); AI-1163 marks
 * a weekly run on main. Null on runs from before AI-882.
 */
export function commitLine(
  run: Pick<TaskEvalRun, "harnessSha" | "pullRequest" | "mergedAt" | "branch"> &
    Partial<Pick<TaskEvalRun, "weekly">>,
): string | null {
  if (!run.harnessSha) return null;
  const at = `Platform commit ${run.harnessSha.slice(0, 7)}`;
  if (run.pullRequest === null && run.branch)
    return `${at} on branch ${run.branch} (procedures only)`;
  // AI-1163: the weekly run on main.
  if (run.pullRequest === null) return `${at} on main${run.weekly ? " (weekly run)" : ""}`;
  return `${at} on PR #${run.pullRequest}${run.mergedAt ? ", merged" : ""}`;
}

function Verdict({ v }: { v: TaskEvalVerdict }) {
  return (
    <span className="block">
      <span className={`font-medium ${VERDICT_TONE[v.state]}`}>{VERDICT_LABEL[v.state]}</span>
      <span className="text-muted-foreground"> · {verdictLine(v)}</span>
      {v.reasons.map((r) => (
        <span key={r} className="block text-destructive">
          {r}
        </span>
      ))}
    </span>
  );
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
        {c.configuration && <span className="text-xs font-medium">{c.configuration}</span>}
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

const CASE_STATE_LABEL: Record<TaskEvalCandidate["state"], string> = {
  candidate: "Candidate",
  active: "Active",
  dropped: "Dropped",
  retired: "Retired",
};

const CASE_STATE_TONE: Record<TaskEvalCandidate["state"], string> = {
  candidate: "text-foreground",
  active: "text-success",
  dropped: "text-muted-foreground",
  retired: "text-muted-foreground",
};

/**
 * AI-944: what failed before the fix, and what the case replays with. AI-1195: a case added from
 * a past agent task says so, with its step and starting commit.
 */
export function recordedCaseFacts(c: TaskEvalCandidate): string {
  const pr = c.pullRequest !== null ? ` · PR #${c.pullRequest}` : "";
  if (c.source === "agent_task") {
    return `added from a past ${c.step} task${pr} · started at ${c.baseSha.slice(0, 7)}`;
  }
  const failed = c.failure === "build_failed" ? "build failed" : "needed a fix task";
  const tests = `${c.hiddenTests.length} test file${c.hiddenTests.length === 1 ? "" : "s"}`;
  const good = c.knownGoodSha ? ` · known good ${c.knownGoodSha.slice(0, 7)}` : "";
  return `${failed}${pr} · base ${c.baseSha.slice(0, 7)}${good} · ${tests}`;
}

/** AI-944: recorded cases, newest first. Autopilot accepts candidates; AI-1195: Andy adds tasks. */
function RecordedCases({ cases }: { cases: TaskEvalCandidate[] }) {
  return (
    <div role="group" aria-label="Recorded cases" className="space-y-1">
      <h4 className="heading-group">Recorded cases</h4>
      <p className="text-xs text-muted-foreground">
        When a ticket whose build failed, or that needed a fix task, has its pull request merged,
        its base commit, merged commit and changed tests become a candidate, which Autopilot
        accepts. A past build, refine or fix task becomes an active case from its page (Add as eval
        case), pinned to the commit it started from. Each project keeps at most 20 active cases,
        retiring the oldest.
      </p>
      {cases.length === 0 ? (
        <p className="text-xs text-muted-foreground">No case recorded yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {cases.map((c) => (
            <li key={c.id} className="flex flex-col gap-0.5 px-3 py-2">
              <div className="flex flex-wrap items-baseline gap-x-3">
                <span className={`w-16 text-xs font-medium ${CASE_STATE_TONE[c.state]}`}>
                  {CASE_STATE_LABEL[c.state]}
                </span>
                <span className="text-xs">
                  {c.ticketKey}: {c.ticketTitle}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{recordedCaseFacts(c)}</p>
              {c.stateReason && <p className="text-xs">{c.stateReason}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The panel: Start eval run, and the latest runs, newest first. */
export function TaskEvalsSection() {
  const api = useApi();
  const queryClient = useQueryClient();
  const evals = useTaskEvals();
  const [branch, setBranch] = useState("");
  const start = useMutation({
    mutationFn: async () => {
      const name = branch.trim();
      const body = name ? { cases: [], branch: name } : { cases: [] };
      return unwrap(await api.POST("/api/task-evals", { body }));
    },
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
      <h3 className="heading-section">Task evals</h3>
      <p className="text-xs text-muted-foreground">
        Replays up to {TASK_EVAL_LIMITS.casesPerRun} past tickets as real build, refine and fix
        tasks at the commit each started from, and past pull request diffs through the adversarial
        and security reviews, all at once within the agent task limits, to compare models, effort
        and procedures. Subscription only: no money, and it stops at the 80% quota reserve. No pull
        request is opened. Cases live in <code>platform/evals/tasks/</code>. Name a branch of this
        repo to run the cases with that branch&apos;s procedures; the cases themselves still come
        from main.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="Branch whose procedures to run (empty: main)"
          placeholder="Branch (optional)"
          className={input}
          value={branch}
          disabled={inFlight || start.isPending}
          onChange={(e) => setBranch(e.target.value)}
        />
        <ActionButton
          mutation={start}
          pending="Starting…"
          done={false}
          variant="outline"
          className={`h-auto ${button}`}
          disabled={inFlight}
        >
          Start eval run
        </ActionButton>
        {inFlight && (
          <span className="text-xs text-muted-foreground">A run is in flight; one at a time.</span>
        )}
      </div>
      <ComparisonForm inFlight={inFlight} />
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
              <span className="font-medium">{RUN_LABEL[run.status]}</span>
              {run.weekly && <span className="font-medium"> · Weekly</span>} · {run.trigger} ·{" "}
              {dateTime(run.createdAt)} · {run.cases.filter((c) => c.state === "passed").length} of{" "}
              {run.cases.length} passed
              {commitLine(run) && (
                <span className="block text-muted-foreground">{commitLine(run)}</span>
              )}
              {run.stopReason && (
                <span className="block text-muted-foreground">{run.stopReason}</span>
              )}
              {run.verdict && <Verdict v={run.verdict} />}
            </p>
            {run.configurations.length > 0 && <ComparisonTable run={run} />}
            <ul className="divide-y divide-border text-sm">
              {run.cases.map((c) => (
                <CaseRow key={`${c.caseId}:${c.configuration ?? ""}`} c={c} />
              ))}
            </ul>
          </div>
        ))
      )}
      <RecordedCases cases={evals.data.cases} />
    </section>
  );
}
