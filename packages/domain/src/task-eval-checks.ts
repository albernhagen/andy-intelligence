import { TASK_EVALS_CHECK, type CommitCheck, type TaskEvalRun } from "@andy/contracts";

/**
 * AI-885: the `task-evals` check on a platform PR's head, so a score can block a merge. In
 * progress while the PR's eval run goes; success when its verdict passed, or when the PR changes
 * no agent tool or procedure file; failure when the score dropped, cases were skipped at the
 * quota reserve, or there is no main run to compare with. Each post adds a newer check of the
 * same name.
 */

export { TASK_EVALS_CHECK };

/** Where the eval runs show: Settings → Default models → Task evals. Null without an https origin. */
export function evalRunsLink(appUrl: string | null): string | null {
  if (!appUrl?.startsWith("https://")) return null;
  return `${appUrl.replace(/\/+$/, "")}/settings/models`;
}

const runLine = (run: TaskEvalRun, link: string | null) =>
  link ? `Run: [${run.id}](${link}) (Settings → Default models → Task evals).` : `Run: ${run.id}.`;

/** The run started on the PR's head. */
export function runningCheck(run: TaskEvalRun, link: string | null): CommitCheck {
  return {
    name: TASK_EVALS_CHECK,
    status: "in_progress",
    conclusion: null,
    title: "Eval run in progress",
    summary: `${run.cases.length} cases run one at a time, then compared with main's newest run.\n\n${runLine(run, link)}`,
    detailsUrl: link,
  };
}

/** The PR changes no agent tool or procedure file: nothing to measure, so the check passes. */
export function notHarnessCheck(): CommitCheck {
  return {
    name: TASK_EVALS_CHECK,
    status: "completed",
    conclusion: "success",
    title: "Not an agent tool change",
    summary: "This PR changes no agent tool or procedure file, so no eval run is needed.",
    detailsUrl: null,
  };
}

const usd = (n: number) => `$${n}`;

/** The run ended: finished with a verdict, or stopped with cases skipped. */
export function endedCheck(run: TaskEvalRun, link: string | null): CommitCheck {
  const { title, failed, why } = outcomeOf(run);
  const lines = [...why, ...scoreLines(run), runLine(run, link)];
  if (!run.testsChange) {
    lines.push(
      "This run read none of the PR's changed files from its head, so it measured main's agent tool.",
    );
  }
  return {
    name: TASK_EVALS_CHECK,
    status: "completed",
    conclusion: failed ? "failure" : "success",
    title,
    summary: lines.join("\n\n").slice(0, 4000),
    detailsUrl: link,
  };
}

function outcomeOf(run: TaskEvalRun): { title: string; failed: boolean; why: string[] } {
  const skipped = run.cases.filter((c) => c.state === "skipped").length;
  if (run.status !== "finished" || skipped > 0) {
    return {
      title: "Cases skipped at the quota reserve",
      failed: true,
      why: [
        `${skipped} of ${run.cases.length} cases were skipped: ${run.stopReason ?? "the run stopped."} Push again to start a new run.`,
      ],
    };
  }
  const v = run.verdict;
  if (!v)
    return { title: "No verdict", failed: true, why: ["The run finished without a verdict."] };
  if (v.state === "no_baseline") {
    return {
      title: "No main run to compare with",
      failed: true,
      why: [
        "No finished main run on the same models and effort levels to compare with. Start a main run from Settings, then push again.",
      ],
    };
  }
  if (v.state === "failed") return { title: "Score dropped", failed: true, why: v.reasons };
  return { title: `Passed: ${v.passRate}% of cases`, failed: false, why: [] };
}

function scoreLines(run: TaskEvalRun): string[] {
  const v = run.verdict;
  if (!v) return [];
  const passed = run.cases.filter((c) => c.state === "passed").length;
  const cost =
    v.costPerCompletedUsd === null ? "none passed" : `${usd(v.costPerCompletedUsd)} at API prices`;
  const lines = [
    `Pass rate: ${v.passRate}% (${passed} of ${run.cases.length} cases).`,
    `Cost per passed case: ${cost}.`,
  ];
  if (v.baselineRunId !== null) {
    const baseCost =
      v.baselineCostPerCompletedUsd === null ? "none passed" : usd(v.baselineCostPerCompletedUsd);
    lines.push(
      `Compared with: main run ${v.baselineRunId}, ${v.baselinePassRate ?? 0}% pass rate, ${baseCost} per passed case.`,
    );
  } else {
    lines.push("Compared with: no main run.");
  }
  return lines;
}
