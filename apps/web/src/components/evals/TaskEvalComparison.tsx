import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Effort,
  TASK_EVAL_LIMITS,
  type TaskEvalCaseResult,
  type TaskEvalConfiguration,
  type TaskEvalConfigurationScore,
  type TaskEvalRun,
} from "@andy/contracts";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { unwrap, useApi } from "@/lib/api";
import { elapsed } from "@/lib/format";
import { CLAUDE_MODEL_PICKS, modelName } from "@/lib/settings-labels";

/**
 * AI-1194: comparisons (AI-1193) on Settings → Default models → Task evals. Pick two to four
 * model and effort configurations and start one through `POST /api/task-evals`; a comparison run
 * then shows each configuration's pass rate, cost per passed case and time in adjacent columns,
 * read as-is from the run's `comparison` record (the same figures MCP `task_evals` returns), and
 * each case's result under each configuration, linked to its agent task.
 */

type EffortLevel = (typeof Effort.options)[number];
interface Pick {
  model: string;
  effort: EffortLevel | null;
}

const EFFORT_PICKS = [
  { value: null, label: "Default" },
  ...Effort.options.map((e) => ({ value: e, label: e })),
] as const;

const MODEL_PICKS = CLAUDE_MODEL_PICKS.map((p) => ({ value: p.model, label: modelName(p.model) }));

/** A pick's configuration name, e.g. "Opus high" or "Sonnet default". */
export const configurationName = (p: Pick) => `${modelName(p.model)} ${p.effort ?? "default"}`;

/**
 * A pick as a configuration: the same subscription model and effort for build, refine, fix and
 * review (AI-1136).
 */
export function configurationOf(p: Pick): TaskEvalConfiguration {
  const route = { provider: "claude-sub" as const, model: p.model, effort: p.effort };
  return { name: configurationName(p), build: route, refine: route, fix: route, review: route };
}

/** One configuration's figures as the panel shows them; "When it ends" before the record is set. */
export function scoreCells(score: TaskEvalConfigurationScore | undefined): {
  passRate: string;
  costPerPassed: string;
  time: string;
} {
  if (!score)
    return { passRate: "When it ends", costPerPassed: "When it ends", time: "When it ends" };
  const ran = score.cases - score.skipped;
  const skipped = score.skipped > 0 ? `, ${score.skipped} skipped` : "";
  return {
    passRate:
      score.passRate === null
        ? `No case ran${skipped}`
        : `${score.passRate}% (${score.passed} of ${ran}${skipped})`,
    costPerPassed:
      score.costPerPassedUsd === null
        ? "No case passed"
        : `~$${score.costPerPassedUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`,
    time: elapsed(score.seconds * 1000),
  };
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

const cell = "px-3 py-1.5 text-left align-top";

/** A comparison run's configurations side by side: figures, then each case's result. */
export function ComparisonTable({ run }: { run: TaskEvalRun }) {
  const names = run.configurations.map((k) => k.name);
  const scores = names.map((n) => scoreCells(run.comparison?.find((s) => s.name === n)));
  const caseIds = [...new Set(run.cases.map((c) => c.caseId))];
  const rows: [string, string[]][] = [
    ["Pass rate", scores.map((s) => s.passRate)],
    ["Cost per passed case", scores.map((s) => s.costPerPassed)],
    ["Time", scores.map((s) => s.time)],
  ];
  return (
    <div className="relative overflow-x-auto border-b border-border">
      <table aria-label="Comparison" className="w-full text-xs tabular-nums">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={`${cell} font-medium text-muted-foreground`}>
              Configuration
            </th>
            {names.map((n) => (
              <th key={n} scope="col" className={`${cell} font-medium`}>
                {n}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, values]) => (
            <tr key={label}>
              <th scope="row" className={`${cell} font-normal text-muted-foreground`}>
                {label}
              </th>
              {values.map((v, i) => (
                <td key={names[i]} className={cell}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
          {caseIds.map((id) => (
            <tr key={id} className="border-t border-border">
              <th scope="row" className={`${cell} font-mono font-normal`}>
                {id}
              </th>
              {names.map((n) => {
                const c = run.cases.find((x) => x.caseId === id && x.configuration === n);
                return (
                  <td key={n} className={cell}>
                    {c && <CaseResult c={c} configuration={n} />}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CaseResult({ c, configuration }: { c: TaskEvalCaseResult; configuration: string }) {
  const label = STATE_LABEL[c.state];
  const tone = `font-medium ${STATE_TONE[c.state]}`;
  if (!c.runId || !c.projectId) return <span className={tone}>{label}</span>;
  return (
    <Link
      to="/p/$projectId/runs/$runId"
      params={{ projectId: c.projectId, runId: c.runId }}
      aria-label={`${label}: agent task for ${c.caseId} under ${configuration}`}
      className={`${tone} underline`}
    >
      {label}
    </Link>
  );
}

/** Pick configurations and start a comparison; the API's refusal shows beside the button. */
export function ComparisonForm({ inFlight }: { inFlight: boolean }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [picks, setPicks] = useState<Pick[]>([
    { model: "opus", effort: null },
    { model: "sonnet", effort: null },
  ]);
  const start = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/task-evals", {
          body: { cases: [], configurations: picks.map(configurationOf) },
        }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["task-evals"] }),
  });
  const set = (i: number, patch: Partial<Pick>) =>
    setPicks(picks.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <div role="group" aria-label="Compare configurations" className="space-y-2">
      <h4 className="heading-group">Compare configurations</h4>
      <p className="text-xs text-muted-foreground">
        Runs every case once under each configuration, at most {TASK_EVAL_LIMITS.comparisonTasks}{" "}
        agent tasks in all, on the subscription. Each configuration&apos;s model and effort apply to
        the build, refine, fix and review steps.
      </p>
      <ol className="space-y-2">
        {picks.map((p, i) => {
          const name = `Configuration ${i + 1}`;
          return (
            <li key={i} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="w-28 font-medium">{configurationName(p)}</span>
              <Segmented
                label={`${name} model`}
                value={p.model}
                options={MODEL_PICKS}
                onChange={(model) => set(i, { model })}
              />
              <Segmented
                label={`${name} effort`}
                value={p.effort}
                options={EFFORT_PICKS}
                onChange={(effort) => set(i, { effort })}
              />
              {picks.length > 2 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-11 sm:h-8"
                  aria-label={`Remove ${name}`}
                  onClick={() => setPicks(picks.filter((_, j) => j !== i))}
                >
                  Remove
                </Button>
              )}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        {picks.length < TASK_EVAL_LIMITS.configurations && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-11 sm:h-8"
            onClick={() => setPicks([...picks, { model: "haiku", effort: null }])}
          >
            Add configuration
          </Button>
        )}
        <ActionButton
          mutation={start}
          pending="Starting…"
          done={false}
          variant="outline"
          size="sm"
          className="h-11 sm:h-8"
          disabled={inFlight}
        >
          Start comparison
        </ActionButton>
      </div>
    </div>
  );
}
