import type { Firestore } from "@google-cloud/firestore";
import { StoredRunDay, isStaleRunDay, type DashboardDayStore } from "@andy/contracts";

/**
 * `dashboardDays/{projectId}|{day}`: server-only, like every collection (the rules deny all
 * client access). A new collection of derived data: nothing to migrate, no SCHEMA_VERSION bump.
 */
export const DASHBOARD_DAYS_COLLECTION = "dashboardDays";

/** Each part percent-encoded: no "/" (not allowed in a document id) and no "|" inside a part. */
export const dayDocId = (projectId: string, day: string) =>
  `${encodeURIComponent(projectId)}|${encodeURIComponent(day)}`;

/**
 * A stored record, or null when it doesn't parse. Derived data has no schema version (`_v`): a
 * record of an older shape reads as missing and is rebuilt. Parsed here rather than through
 * `zodConverter` from `./index`, which re-exports this file (an import cycle).
 */
function parsed(id: string, data: unknown): StoredRunDay | null {
  const result = StoredRunDay.safeParse(data);
  if (result.success) return result.data;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "dashboard day record doesn't parse; it is rebuilt",
      component: "dashboard-day-store",
      id,
    }),
  );
  return null;
}

/** DashboardDayStore on Firestore (AI-624, ADR-0227). */
export class FirestoreDashboardDayStore implements DashboardDayStore {
  constructor(private readonly db: Firestore) {}

  private ref(projectId: string, day: string) {
    return this.db.collection(DASHBOARD_DAYS_COLLECTION).doc(dayDocId(projectId, day));
  }

  async list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]> {
    if (days.length === 0) return [];
    // One batched read by document id: at most one document per asked day (ADR-0028).
    const snaps = await this.db.getAll(...days.map((d) => this.ref(projectId, d)));
    return snaps.flatMap((s) => {
      const record = s.exists ? parsed(s.id, s.data()) : null;
      return record ? [record] : [];
    });
  }

  async put(record: StoredRunDay): Promise<boolean> {
    const next = StoredRunDay.parse(record);
    const ref = this.ref(next.projectId, next.day);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const stored = snap.exists ? parsed(snap.id, snap.data()) : null;
      if (stored && isStaleRunDay(stored, next)) return false;
      const keep = stored?.dirtyAt && Date.parse(stored.dirtyAt) >= Date.parse(next.readAt);
      tx.set(ref, keep ? { ...next, dirtyAt: stored.dirtyAt } : next);
      return true;
    });
  }

  async markDirty(projectId: string, day: string, at: string): Promise<void> {
    try {
      await this.ref(projectId, day).update({ dirtyAt: at });
    } catch (err) {
      // No record yet: the first dashboard read builds it from the day's tasks.
      if ((err as { code?: number }).code === 5) return;
      throw err;
    }
  }
}
