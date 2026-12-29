import type { CatalogModelEval, TaskEvalRun } from "@andy/contracts";

// Split from task-evals.ts (AI-884: max-lines): a new model version's eval line.

/** AI-703: an alias move's eval, as Settings → Default models and MCP get_model_catalog show it. */
export interface AliasEvalView {
  state: "not_started" | "running" | "stopped" | "finished" | "gone";
  runId: string | null;
  /** One plain line: the comparison, or why there is none yet. */
  line: string;
  passRate: number | null;
  costPerPassedUsd: number | null;
  /** The last finished run on the same models from before the move; null when there was none. */
  before: { runId: string; passRate: number | null; costPerPassedUsd: number | null } | null;
}

const perPassed = (n: number | null) =>
  n === null ? "no case passed" : `~$${n.toFixed(2)} per passed case`;

/**
 * A new model version's eval line (AI-703) from the note the refresh stored and the run it
 * names (null when the run is gone from the recent list). Null when the move started nothing.
 */
export function aliasEvalView(
  note: CatalogModelEval | null,
  run: TaskEvalRun | null,
): AliasEvalView | null {
  if (!note) return null;
  const empty = { passRate: null, costPerPassedUsd: null, before: null };
  if (!note.runId) {
    return {
      state: "not_started",
      runId: null,
      line: note.note ?? "No eval run started.",
      ...empty,
    };
  }
  if (!run) {
    return {
      state: "gone",
      runId: note.runId,
      line: "The eval run is no longer in the recent list.",
      ...empty,
    };
  }
  if (run.status === "running") {
    const done = run.cases.filter((c) => c.state !== "waiting" && c.state !== "running").length;
    return {
      state: "running",
      runId: run.id,
      line: `Eval run in progress: ${done} of ${run.cases.length} cases done.`,
      ...empty,
    };
  }
  if (run.status === "stopped" || !run.verdict) {
    return {
      state: "stopped",
      runId: run.id,
      line: `The eval run stopped: ${run.stopReason ?? "no result"}`,
      ...empty,
    };
  }
  const v = run.verdict;
  const now = `New version: ${v.passRate}% passed, ${perPassed(v.costPerCompletedUsd)}`;
  const before =
    v.baselineRunId === null
      ? null
      : {
          runId: v.baselineRunId,
          passRate: v.baselinePassRate,
          costPerPassedUsd: v.baselineCostPerCompletedUsd,
        };
  return {
    state: "finished",
    runId: run.id,
    line: before
      ? `${now}. Before the move: ${before.passRate}% passed, ${perPassed(before.costPerPassedUsd)}.`
      : `${now}. No earlier eval run on these models to compare with.`,
    passRate: v.passRate,
    costPerPassedUsd: v.costPerCompletedUsd,
    before,
  };
}
