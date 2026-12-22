import {
  TASK_EVAL_LIMITS,
  WorkTrackerError,
  type TaskEvalCaseResult,
  type TaskEvalRun,
  type TaskEvalStore,
} from "@andy/contracts";

/** The store's optimistic write lost to another writer. */
export function isConflict(err: unknown): boolean {
  return err instanceof WorkTrackerError && err.code === "conflict";
}

/**
 * AI-1154 (ADR-0482): writes one case of the eval run as stored now, retrying when another case's
 * end wrote first. Only the claim holder writes a claimed case, so a retry can't undo another
 * writer's change to it.
 */
export async function writeCase(
  store: TaskEvalStore,
  stamp: (run: TaskEvalRun) => string,
  evalRunId: string,
  index: number,
  patch: Partial<TaskEvalCaseResult>,
): Promise<TaskEvalRun> {
  for (let attempt = 0; ; attempt++) {
    const run = await store.get(evalRunId);
    if (!run) throw new WorkTrackerError("not_found", "the eval run is gone");
    const cases = [...run.cases];
    cases[index] = { ...cases[index], ...patch } as TaskEvalCaseResult;
    try {
      return await store.put({ ...run, cases, updatedAt: stamp(run) }, run.updatedAt);
    } catch (err) {
      if (!isConflict(err) || attempt >= 2 * TASK_EVAL_LIMITS.casesPerRun) throw err;
    }
  }
}
