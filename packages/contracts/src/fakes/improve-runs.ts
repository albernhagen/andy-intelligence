import { ImproveRun } from "../entities/improve-run";
import type { ImproveRunStore } from "../ports/improve-runs";

/** In-memory ImproveRunStore (AI-1117): synchronous updates, so atomic within one process. */
export class InMemoryImproveRunStore implements ImproveRunStore {
  private readonly rows = new Map<string, ImproveRun>();

  async get(projectId: string, week: string): Promise<ImproveRun | null> {
    const r = this.rows.get(`${projectId}/${week}`);
    return r ? structuredClone(r) : null;
  }

  async list(projectId: string, limit: number): Promise<ImproveRun[]> {
    return [...this.rows.values()]
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.week.localeCompare(a.week))
      .slice(0, Math.max(0, limit))
      .map((r) => structuredClone(r));
  }

  async create(run: ImproveRun): Promise<boolean> {
    const r = ImproveRun.parse(run);
    const key = `${r.projectId}/${r.week}`;
    if (this.rows.has(key)) return false;
    this.rows.set(key, r);
    return true;
  }

  async put(run: ImproveRun): Promise<void> {
    const r = ImproveRun.parse(run);
    this.rows.set(`${r.projectId}/${r.week}`, r);
  }
}
