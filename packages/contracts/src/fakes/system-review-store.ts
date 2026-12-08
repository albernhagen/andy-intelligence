import {
  SYSTEM_REVIEW_LIST_MAX,
  SystemReviewRun,
  SystemReviewSummary,
} from "../entities/system-review";
import {
  SYSTEM_REVIEW_SUMMARY_LIST_MAX,
  type SystemReviewStore,
  type SystemReviewSummaryStore,
} from "../ports/system-review-store";

const key = (projectId: string, id: string) => `${projectId}\u0000${id}`;

/** In-memory SystemReviewStore: synchronous updates, so atomic within one process. */
export class InMemorySystemReviewStore implements SystemReviewStore {
  private readonly rows = new Map<string, SystemReviewRun>();

  async get(projectId: string, id: string): Promise<SystemReviewRun | null> {
    const r = this.rows.get(key(projectId, id));
    return r ? structuredClone(r) : null;
  }

  async put(run: SystemReviewRun): Promise<SystemReviewRun> {
    const r = SystemReviewRun.parse(run);
    const k = key(r.projectId, r.id);
    const stored = this.rows.get(k);
    if (stored && stored.sourceVersion > r.sourceVersion) return structuredClone(stored);
    this.rows.set(k, r);
    return structuredClone(r);
  }

  async update(
    projectId: string,
    id: string,
    apply: (run: SystemReviewRun | null) => SystemReviewRun | null,
  ): Promise<SystemReviewRun | null> {
    const k = key(projectId, id);
    const stored = this.rows.get(k);
    const next = apply(stored ? structuredClone(stored) : null);
    if (!next) return stored ? structuredClone(stored) : null;
    const r = SystemReviewRun.parse(next);
    if (r.projectId !== projectId || r.id !== id) throw new Error("update must keep the run's id");
    this.rows.set(k, r);
    return structuredClone(r);
  }

  async list(projectId: string, limit: number): Promise<SystemReviewRun[]> {
    const n = Math.max(0, Math.min(limit, SYSTEM_REVIEW_LIST_MAX));
    return [...this.rows.values()]
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.ranAt.localeCompare(a.ranAt))
      .slice(0, n)
      .map((r) => structuredClone(r));
  }
}

/** In-memory SystemReviewSummaryStore (AI-593): synchronous updates, atomic in one process. */
export class InMemorySystemReviewSummaryStore implements SystemReviewSummaryStore {
  private readonly rows = new Map<string, SystemReviewSummary>();

  async get(projectId: string, week: string): Promise<SystemReviewSummary | null> {
    const r = this.rows.get(key(projectId, week));
    return r ? structuredClone(r) : null;
  }

  async update(
    projectId: string,
    week: string,
    apply: (summary: SystemReviewSummary | null) => SystemReviewSummary | null,
  ): Promise<SystemReviewSummary | null> {
    const k = key(projectId, week);
    const stored = this.rows.get(k);
    const next = apply(stored ? structuredClone(stored) : null);
    if (!next) return stored ? structuredClone(stored) : null;
    const r = SystemReviewSummary.parse(next);
    if (r.projectId !== projectId || r.week !== week) {
      throw new Error("update must keep the summary's project and week");
    }
    this.rows.set(k, r);
    return structuredClone(r);
  }

  async list(projectId: string, limit: number): Promise<SystemReviewSummary[]> {
    const n = Math.max(0, Math.min(limit, SYSTEM_REVIEW_SUMMARY_LIST_MAX));
    return [...this.rows.values()]
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.week.localeCompare(a.week))
      .slice(0, n)
      .map((r) => structuredClone(r));
  }
}
