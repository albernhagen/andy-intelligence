import { TASK_EVAL_LIMITS, TaskEvalCandidate, TaskEvalRun } from "../entities/task-evals";
import { WorkTrackerError } from "../ports";
import type { TaskEvalStore } from "../ports/task-eval-store";

/** In-memory TaskEvalStore: synchronous updates, so atomic within one process. */
export class InMemoryTaskEvalStore implements TaskEvalStore {
  private readonly rows = new Map<string, TaskEvalRun>();
  private readonly candidates = new Map<string, TaskEvalCandidate>();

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

  async getCandidate(id: string): Promise<TaskEvalCandidate | null> {
    const c = this.candidates.get(id);
    return c ? structuredClone(c) : null;
  }

  async putCandidate(candidate: TaskEvalCandidate): Promise<TaskEvalCandidate> {
    const c = TaskEvalCandidate.parse(candidate);
    this.candidates.set(c.id, c);
    return structuredClone(c);
  }

  async listCandidates(limit: number): Promise<TaskEvalCandidate[]> {
    return [...this.candidates.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(0, Math.min(limit, TASK_EVAL_LIMITS.casesListed)))
      .map((c) => structuredClone(c));
  }

  async listActiveCandidates(projectId: string): Promise<TaskEvalCandidate[]> {
    return [...this.candidates.values()]
      .filter((c) => c.projectId === projectId && c.state === "active")
      .slice(0, TASK_EVAL_LIMITS.activeCaseReads)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => structuredClone(c));
  }

  async listWaitingCandidates(
    projectId: string,
    stateReason: string | null,
  ): Promise<TaskEvalCandidate[]> {
    return [...this.candidates.values()]
      .filter(
        (c) =>
          c.projectId === projectId && c.state === "candidate" && c.stateReason === stateReason,
      )
      .slice(0, TASK_EVAL_LIMITS.activeCaseReads)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map((c) => structuredClone(c));
  }
}
