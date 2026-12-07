import { StoredRunDay, isStaleRunDay } from "../entities/dashboard-days";
import type { DashboardDayStore } from "../ports/dashboard-days";

/**
 * In-memory DashboardDayStore. Each method reads and writes without an await in between, so
 * concurrent puts are atomic in one process, like the real store's transaction.
 */
export class InMemoryDashboardDayStore implements DashboardDayStore {
  private readonly days = new Map<string, StoredRunDay>();

  async list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]> {
    return structuredClone(days.flatMap((d) => this.days.get(`${projectId}/${d}`) ?? []));
  }

  async put(record: StoredRunDay): Promise<boolean> {
    const next = StoredRunDay.parse(record);
    const key = `${next.projectId}/${next.day}`;
    const stored = this.days.get(key);
    if (stored && isStaleRunDay(stored, next)) return false;
    this.days.set(key, next);
    return true;
  }
}
