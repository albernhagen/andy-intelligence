import { TASK_EVALS_CHECK, type CommitCheck, type TaskEvalRun } from "@andy/contracts";

/**
 * AI-885: the `task-evals` check on a platform PR's head, so a score can block a merge. In
 * progress while the PR's eval run goes or waits on another run; success when its verdict passed,
 * or when the PR changes no agent tool or procedure file; failure when the score dropped. AI-1142
 * (ADR-0476): neutral when there is no main run to compare with. AI-945 (ADR-0470): a run skipped or cut short (the quota
 * reserve, the PR's daily cap, a full waiting list) is neutral on a person's PR, which passes a
 * required check, and a failure on an agent's PR (`agent/` or `claude/` branch), so nothing an agent wrote
 * merges unmeasured. Each post adds a newer check of the same name.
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

/**
 * The PR changes nothing an eval run reads from it (AI-1154: the build, refine and fix procedures
 * and their result schemas), so a run would measure main's: the check passes.
 */
export function notHarnessCheck(): CommitCheck {
  return {
    name: TASK_EVALS_CHECK,
    status: "completed",
    conclusion: "success",
    title: "No eval run needed",
    summary:
      "An eval run reads only the build, refine and fix procedures and their result schemas from a PR. This PR changes none of them, so a run would measure main's agent tool.",
    detailsUrl: null,
  };
}

/**
 * AI-945: whether an agent wrote the PR, by the branch names the agent rules give: the executor's
 * builds push `agent/`, Claude sessions `claude/`, and an agent with no assigned branch
 * `<KEY>/<short-name>` (AGENTS.md), and AI-1120's Improve runs `improve/`. PR authors can't tell them apart (sessions push as Andy), so
 * only other branch names count as a person's.
 */
export const isAgentPr = (headRef: string) =>
  /^(agent|claude|improve)\//.test(headRef) || /^[A-Z][A-Z0-9]{0,9}-\d+\//.test(headRef);

/** What a skipped run means for the PR: neutral for a person's, a failure for an agent's. */
const skipConclusion = (agent: boolean) => (agent ? "failure" : "neutral");

const skipNote = (agent: boolean, freed = "quota") =>
  agent
    ? `An agent wrote this PR, so it can't merge until a run measures it. Push again, or start a run once ${freed} frees up.`
    : "A person wrote this PR, so the check lets it through unmeasured. Start a run from Settings to measure it.";

/** AI-1450 (ADR-0717): why a run that waited a day for an agent task slot skipped its cases. */
export const NO_SLOT_STOP =
  "No agent task slot came free in 24 hours, so the cases not started were skipped.";

/** AI-945: the PR waits on another eval run; its own starts when that one ends. */
export function waitingCheck(runId: string, link: string | null): CommitCheck {
  return {
    name: TASK_EVALS_CHECK,
    status: "in_progress",
    conclusion: null,
    title: "Waiting for another eval run",
    summary: `One eval run goes at a time. This PR's run starts on its newest commit when run ${runId} ends.${link ? `\n\nRuns: ${link}` : ""}`,
    detailsUrl: link,
  };
}

/** AI-945: the PR gets no run now (`why`, e.g. the quota reserve or its daily cap). */
export function skippedCheck(why: string, agent: boolean, link: string | null): CommitCheck {
  return {
    name: TASK_EVALS_CHECK,
    status: "completed",
    conclusion: skipConclusion(agent),
    title: "Eval run skipped",
    summary: `No eval run: ${why}.\n\n${skipNote(agent)}`,
    detailsUrl: link,
  };
}

const usd = (n: number) => `$${n}`;

/**
 * The run ended: finished with a verdict, or stopped with cases skipped. `agent`: an agent wrote
 * the PR (`isAgentPr`); decides a skip's conclusion.
 */
export function endedCheck(run: TaskEvalRun, link: string | null, agent: boolean): CommitCheck {
  const { title, conclusion, why } = outcomeOf(run, agent);
  const lines = [...why, ...scoreLines(run), runLine(run, link)];
  if (!run.testsChange) {
    lines.push(
      "This run read none of the PR's changed files from its head, so it measured main's agent tool.",
    );
  }
  return {
    name: TASK_EVALS_CHECK,
    status: "completed",
    conclusion,
    title,
    summary: lines.join("\n\n").slice(0, 4000),
    detailsUrl: link,
  };
}

/** AI-1450: the cases that ran; one that never got an agent task counts in no pass rate. */
export const casesThatRan = (cases: readonly TaskEvalRun["cases"][number][]) =>
  cases.filter((c) => c.state === "passed" || (c.state === "failed" && c.runId !== null));

/** AI-1142: the floor a run with no main run to compare with must clear: one case passed. */
export const anyCasePassed = (run: Pick<TaskEvalRun, "cases">) =>
  run.cases.some((c) => c.state === "passed");

type Outcome = { title: string; conclusion: "success" | "neutral" | "failure"; why: string[] };

function outcomeOf(run: TaskEvalRun, agent: boolean): Outcome {
  const skipped = run.cases.filter((c) => c.state === "skipped").length;
  if (run.status !== "finished" || skipped > 0) {
    const noSlot = run.stopReason === NO_SLOT_STOP;
    return {
      title: noSlot
        ? "Cases skipped: no free agent task slot"
        : "Cases skipped at the quota reserve",
      conclusion: skipConclusion(agent),
      why: [
        `${skipped} of ${run.cases.length} cases were skipped: ${run.stopReason ?? "the run stopped."}`,
        skipNote(agent, noSlot ? "a task slot" : "quota"),
      ],
    };
  }
  const v = run.verdict;
  if (!v)
    return {
      title: "No verdict",
      conclusion: "failure",
      why: ["The run finished without a verdict."],
    };
  // AI-1142 (ADR-0476): neutral, so a required check never waits on a main run nothing starts;
  // a failure when the PR's own change passed no case, since nothing else would catch it.
  if (v.state === "no_baseline" && run.testsChange && !anyCasePassed(run)) {
    return {
      title: "No case passed",
      conclusion: "failure",
      why: [
        "No case passed with this PR's changes, and there is no main run to compare with. Fix the change, or start a main run from Settings, then push again.",
      ],
    };
  }
  if (v.state === "no_baseline") {
    return {
      title: "No main run to compare with",
      conclusion: "neutral",
      why: [
        "No finished main run on the same models and effort levels to compare with, so the score isn't compared and the check lets the PR through. Start a main run from Settings so later runs have one to compare with; if this run read the PR's changes, it becomes main's run to compare with when the PR merges.",
      ],
    };
  }
  if (v.state === "failed")
    return { title: "Score dropped", conclusion: "failure", why: v.reasons };
  return { title: `Passed: ${v.passRate}% of cases`, conclusion: "success", why: [] };
}

function scoreLines(run: TaskEvalRun): string[] {
  const v = run.verdict;
  if (!v) return [];
  const passed = run.cases.filter((c) => c.state === "passed").length;
  const ran = casesThatRan(run.cases).length;
  const unstarted = run.cases.length - ran;
  const cost =
    v.costPerCompletedUsd === null ? "none passed" : `${usd(v.costPerCompletedUsd)} at API prices`;
  const lines = [
    `Pass rate: ${v.passRate}% (${passed} of ${ran} cases).${unstarted > 0 ? ` ${unstarted} never started.` : ""}`,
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
