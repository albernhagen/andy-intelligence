import type { Firestore, FirestoreDataConverter } from "@google-cloud/firestore";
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
 * Parses on write and read. Derived data has no schema version (`_v`): a record of an older
 * shape fails to parse, and deleting the collection rebuilds it. Kept here rather than
 * `zodConverter` from `./index`, which re-exports this file (an import cycle).
 */
const converter: FirestoreDataConverter<StoredRunDay> = {
  toFirestore: (value) => StoredRunDay.parse(value),
  fromFirestore: (snapshot) => StoredRunDay.parse(snapshot.data()),
};

/** DashboardDayStore on Firestore (AI-624, ADR-0227). */
export class FirestoreDashboardDayStore implements DashboardDayStore {
  constructor(private readonly db: Firestore) {}

  private days() {
    return this.db.collection(DASHBOARD_DAYS_COLLECTION).withConverter(converter);
  }

  async list(projectId: string, days: readonly string[]): Promise<StoredRunDay[]> {
    if (days.length === 0) return [];
    // One batched read by document id: at most one document per asked day (ADR-0028).
    const snaps = await this.db.getAll(...days.map((d) => this.days().doc(dayDocId(projectId, d))));
    // getAll drops the converter type; each snapshot was still read through it.
    return snaps.flatMap((s) => {
      const data = s.data();
      return data ? [data as StoredRunDay] : [];
    });
  }

  async put(record: StoredRunDay): Promise<boolean> {
    const next = StoredRunDay.parse(record);
    const ref = this.days().doc(dayDocId(next.projectId, next.day));
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if (stored && isStaleRunDay(stored, next)) return false;
      tx.set(ref, next);
      return true;
    });
  }
}
