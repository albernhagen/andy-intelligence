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
  if (isMarkOnly(data)) return null; // a normal state: a task ended before the day had a record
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

/** A document `markDirty` wrote before the day's first record: `dirtyAt` and nothing else. */
const isMarkOnly = (data: unknown): boolean =>
  typeof data === "object" && data !== null && Object.keys(data).length === 1 && "dirtyAt" in data;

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
      // A mark-only document (a task ended before the day had a record) doesn't parse, but its
      // mark still counts.
      const raw: unknown = snap.exists ? snap.get("dirtyAt") : null;
      const mark = typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? raw : null;
      const keep = mark !== null && Date.parse(mark) >= Date.parse(next.readAt);
      tx.set(ref, keep ? { ...next, dirtyAt: mark } : next);
      return true;
    });
  }

  async markDirty(projectId: string, day: string, at: string): Promise<void> {
    // Merged in, so a day with no record yet gets a mark-only document: it reads as missing
    // (it doesn't parse) and a rebuild that read the day earlier keeps the mark.
    await this.ref(projectId, day).set({ dirtyAt: at }, { merge: true });
  }
}
