import type { Run, RunStatus, RunStep } from "../entities";
import {
  ACTIVE_RUN_STATUSES,
  RUN_LIST_READ_MAX,
  type NewRun,
  type RunPatch,
  type RunStore,
} from "../ports";
import { applyRunPatch, buildRun, newestFirst } from "../ports/run-support";
import { notFound } from "../ports/work-tracker-support";

/** In-memory RunStore. Check-and-write has no await in between, so updates are atomic. */
export class InMemoryRunStore implements RunStore {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async create(input: NewRun): Promise<Run> {
    const run = buildRun(input, crypto.randomUUID(), this.now());
    this.runs.set(run.id, run);
    return structuredClone(run);
  }

  async get(runId: string): Promise<Run | null> {
    const run = this.runs.get(runId);
    return run ? structuredClone(run) : null;
  }

  async listForTicket(projectId: string, ticketId: string, step?: RunStep): Promise<Run[]> {
    return [...this.runs.values()]
      .filter((r) => r.projectId === projectId && r.ticketId === ticketId)
      .filter((r) => step === undefined || r.step === step)
      .slice(0, RUN_LIST_READ_MAX)
      .sort(newestFirst)
      .map((r) => structuredClone(r));
  }

  async listActive(projectId: string): Promise<Run[]> {
    // The adapter's cap applies per status, as it reads each status on its own.
    const runs = [...this.runs.values()].filter((r) => r.projectId === projectId);
    return ACTIVE_RUN_STATUSES.flatMap((status) =>
      runs.filter((r) => r.status === status).slice(0, RUN_LIST_READ_MAX),
    )
      .sort(newestFirst)
      .map((r) => structuredClone(r));
  }

  async listEndedBetween(projectId: string, from: string, to: string, limit: number) {
    const within = (r: Run) => !!r.endedAt && r.endedAt >= from && r.endedAt <= to;
    const found = [...this.runs.values()]
      .filter((r) => r.projectId === projectId && within(r))
      .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
    return {
      runs: found.slice(0, limit).map((r) => structuredClone(r)),
      complete: found.length <= limit,
    };
  }

  async update(runId: string, patch: RunPatch, from: readonly RunStatus[]): Promise<Run> {
    const current = this.runs.get(runId);
    if (!current) throw notFound("run", runId);
    const run = applyRunPatch(current, patch, from);
    this.runs.set(runId, run);
    return structuredClone(run);
  }
}
