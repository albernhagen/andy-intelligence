import { StoredRunDay, isStaleRunDay } from "../entities/dashboard-days";
import type { DashboardDayStore } from "../ports/dashboard-days";

/**
 * In-memory DashboardDayStore. Each method reads and writes without an await in between, so
 * concurrent puts are atomic in one process, like the real store's transaction.
 */
export class InMemoryDashboardDayStore implements DashboardDayStore {
  private readonly days = new Map<string, StoredRunDay>();
  /** Marks on days with no record yet. */
  private readonly marks = new Map<string, string>();

  async list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]> {
    return structuredClone(days.flatMap((d) => this.days.get(`${projectId}/${d}`) ?? []));
  }

  async put(record: StoredRunDay): Promise<boolean> {
    const next = StoredRunDay.parse(record);
    const key = `${next.projectId}/${next.day}`;
    const stored = this.days.get(key);
    if (stored && isStaleRunDay(stored, next)) return false;
    const mark = stored ? stored.dirtyAt : (this.marks.get(key) ?? null);
    const keep = mark !== null && Date.parse(mark) >= Date.parse(next.readAt);
    this.days.set(key, keep ? { ...next, dirtyAt: mark } : next);
    this.marks.delete(key);
    return true;
  }

  async markDirty(projectId: string, day: string, at: string): Promise<void> {
    const key = `${projectId}/${day}`;
    const stored = this.days.get(key);
    if (stored) stored.dirtyAt = at;
    else this.marks.set(key, at);
  }
}
