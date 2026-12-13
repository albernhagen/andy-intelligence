import { TASK_EVAL_LIMITS, TaskEvalRun } from "../entities/task-evals";
import { WorkTrackerError } from "../ports";
import type { TaskEvalStore } from "../ports/task-eval-store";

/** In-memory TaskEvalStore: synchronous updates, so atomic within one process. */
export class InMemoryTaskEvalStore implements TaskEvalStore {
  private readonly rows = new Map<string, TaskEvalRun>();

  async get(id: string): Promise<TaskEvalRun | null> {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }

  async put(run: TaskEvalRun, ifUpdatedAt: string | null): Promise<TaskEvalRun> {
    const r = TaskEvalRun.parse(run);
    if ((this.rows.get(r.id)?.updatedAt ?? null) !== ifUpdatedAt) {
      throw new WorkTrackerError("conflict", `eval run ${r.id} changed since it was read`);
    }
    this.rows.set(r.id, r);
    return structuredClone(r);
  }

  async listRecent(limit: number): Promise<TaskEvalRun[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(0, Math.min(limit, TASK_EVAL_LIMITS.listed)))
      .map((r) => structuredClone(r));
  }
}
