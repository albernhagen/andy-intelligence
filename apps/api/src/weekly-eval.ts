import type { TaskEvalService, WeeklyEvalOutcome } from "@andy/domain";

function log(severity: "INFO" | "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "weekly-eval", ...fields }));
}

/**
 * AI-1163: asks for the weekly eval run on main, from the Monday model refresh (Andy 2026-12-22)
 * and after each hourly stall check. Never throws: a refused start is logged, and the next
 * check asks again.
 */
export async function weeklyEval(
  taskEvals: Pick<TaskEvalService, "startWeekly">,
): Promise<WeeklyEvalOutcome | { outcome: "failed"; reason: string }> {
  try {
    const result = await taskEvals.startWeekly();
    log("INFO", "weekly eval asked", { ...result });
    return result;
  } catch (err) {
    const reason = String(err).slice(0, 300);
    log("WARNING", "weekly eval couldn't start", { error: reason });
    return { outcome: "failed", reason };
  }
}

/**
 * The Monday model refresh, then the weekly ask: after the alias moves' run, if any (the weekly
 * run then waits for the next check). Without task evals, the refresh alone.
 */
export const thenWeeklyEval =
  <T>(refresh: () => Promise<T>, taskEvals: Pick<TaskEvalService, "startWeekly"> | null) =>
  async (): Promise<T> => {
    const result = await refresh();
    if (taskEvals) await weeklyEval(taskEvals);
    return result;
  };

/** The weekly ask for the hourly stall check; null without task evals. */
export const weeklyEvalOf = (taskEvals: Pick<TaskEvalService, "startWeekly"> | null) =>
  taskEvals ? () => weeklyEval(taskEvals) : null;
