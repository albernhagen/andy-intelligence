import {
  type Route,
  TASK_EVAL_LIMITS,
  type TaskEvalCaseResult,
  type TaskEvalConfiguration,
  type TaskEvalConfigurationScore,
  type TaskEvalRun,
  TaskEvalStep,
} from "@andy/contracts";
import { PROVIDER_BILLING } from "./provider-billing";

/**
 * AI-1193: comparison runs. A comparison is one task eval run whose chosen cases each run once
 * per named configuration (a model and effort per step), from the case's pinned commit, on the
 * same runner as any eval run (`RunService.startEvalCase` with the configuration's route). It is
 * held by the same quota reserve and agent-task caps, gets per-configuration figures instead of a
 * verdict, and is never main's baseline or a PR's `task-evals` check (`onMainSince`).
 */

/**
 * Why a comparison can't start, or null. Refused: a single configuration, two with one name, a
 * step route billed per use, and more tasks (cases times configurations) than the cap.
 */
/**
 * AI-1136: the cases a run takes at most. A comparison with no cases named takes as many as fit
 * its task cap (2 configurations: 5), so the web form, which names none, still starts one; named
 * cases over the cap are refused by `comparisonProblem` instead.
 */
export function comparisonCaseCap(
  configurations: readonly TaskEvalConfiguration[],
  named: readonly string[],
): number {
  return configurations.length > 1 && named.length === 0
    ? Math.floor(TASK_EVAL_LIMITS.comparisonTasks / configurations.length)
    : TASK_EVAL_LIMITS.casesPerRun;
}

export function comparisonProblem(
  configurations: readonly TaskEvalConfiguration[],
  caseCount: number,
): string | null {
  if (configurations.length === 0) return null;
  if (configurations.length < 2) {
    return "a comparison needs two or more configurations";
  }
  const names = configurations.map((c) => c.name);
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated !== undefined) return `two configurations are named ${repeated}`;
  for (const config of configurations) {
    for (const step of TaskEvalStep.options) {
      const route = config[step];
      if (route && PROVIDER_BILLING[route.provider] !== "subscription") {
        return `configuration ${config.name}'s ${step} route (${route.provider}) bills per use; task evals run on the subscription only`;
      }
    }
  }
  const tasks = caseCount * configurations.length;
  if (tasks > TASK_EVAL_LIMITS.comparisonTasks) {
    return `a comparison runs at most ${TASK_EVAL_LIMITS.comparisonTasks} agent tasks; ${caseCount} cases under ${configurations.length} configurations would run ${tasks}: pick fewer cases or configurations`;
  }
  return null;
}

/** A new run's cases, each once per configuration (case by case); unchanged when none. */
export function asComparison(
  run: TaskEvalRun,
  configurations: readonly TaskEvalConfiguration[],
): TaskEvalRun {
  if (configurations.length === 0) return run;
  return {
    ...run,
    configurations: [...configurations],
    cases: run.cases.flatMap((c) => configurations.map((k) => ({ ...c, configuration: k.name }))),
  };
}

/** The route a comparison case runs on; null: its project's own (not a comparison, or no route). */
export function comparisonRouteOf(run: TaskEvalRun, c: TaskEvalCaseResult): Route | null {
  const route = run.configurations.find((k) => k.name === c.configuration)?.[c.step];
  if (!route) return null;
  return {
    harness: "claude-code",
    provider: route.provider,
    model: route.model,
    ...(route.effort ? { effort: route.effort } : {}),
  };
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** Each configuration's figures over its cases, in the configurations' order. */
export function comparisonScores(run: TaskEvalRun): TaskEvalConfigurationScore[] {
  return run.configurations.map((k) => {
    const cases = run.cases.filter((c) => c.configuration === k.name);
    const ran = cases.filter((c) => c.state === "passed" || c.state === "failed");
    const passed = ran.filter((c) => c.state === "passed").length;
    const cost = cases.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
    return {
      name: k.name,
      cases: cases.length,
      passed,
      skipped: cases.filter((c) => c.state === "skipped").length,
      passRate: ran.length > 0 ? round((passed / ran.length) * 100, 1) : null,
      costPerPassedUsd: passed > 0 ? round(cost / passed, 4) : null,
      seconds: round(
        cases.reduce((sum, c) => sum + (c.seconds ?? 0), 0),
        1,
      ),
    };
  });
}
