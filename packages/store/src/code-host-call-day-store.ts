import { FieldValue, Timestamp, type Firestore } from "@google-cloud/firestore";
import {
  CODE_HOST_CALL_DAYS_KEPT,
  CodeHostCallDay,
  type CodeHostCallDayStore,
} from "@andy/contracts";

/**
 * `codeHostCallDays/{projectId}|{day}` (AI-1060): server-only, like every collection. Counts, not
 * a schema-versioned entity: a document that doesn't parse reads as missing. The platform's
 * (projectId null) id part is `-`, which no project id can be.
 */
export const CODE_HOST_CALL_DAYS_COLLECTION = "codeHostCallDays";

/** Firestore TTL policy field (Terraform `code_host_call_day_ttl`). */
const CODE_HOST_CALL_DAY_TTL_FIELD = "ttl";

const DAY_MS = 24 * 3_600_000;
/** Firestore's most writes in one batch. */
const BATCH_WRITES = 500;

export const callDayDocId = (projectId: string | null, day: string) =>
  `${projectId === null ? "-" : encodeURIComponent(projectId)}|${encodeURIComponent(day)}`;

/** CodeHostCallDayStore on Firestore: blind increments, so adds from every instance count. */
export class FirestoreCodeHostCallDayStore implements CodeHostCallDayStore {
  constructor(private readonly db: Firestore) {}

  private ref(projectId: string | null, day: string) {
    return this.db.collection(CODE_HOST_CALL_DAYS_COLLECTION).doc(callDayDocId(projectId, day));
  }

  async add(counts: readonly CodeHostCallDay[]): Promise<void> {
    const parsed = counts.map((c) => CodeHostCallDay.parse(c));
    if (parsed.length === 0) return;
    // One write per project and day, no read; batches of at most 500 writes (Firestore's limit).
    for (let i = 0; i < parsed.length; i += BATCH_WRITES) {
      await this.addBatch(parsed.slice(i, i + BATCH_WRITES));
    }
  }

  private async addBatch(parsed: readonly CodeHostCallDay[]): Promise<void> {
    const batch = this.db.batch();
    for (const c of parsed) {
      batch.set(
        this.ref(c.projectId, c.day),
        {
          projectId: c.projectId,
          day: c.day,
          calls: FieldValue.increment(c.calls),
          [CODE_HOST_CALL_DAY_TTL_FIELD]: Timestamp.fromMillis(
            Date.parse(c.day) + CODE_HOST_CALL_DAYS_KEPT * DAY_MS,
          ),
        },
        { merge: true },
      );
    }
    await batch.commit();
  }

  async list(projectId: string | null, days: readonly string[]): Promise<CodeHostCallDay[]> {
    if (days.length === 0) return [];
    // One batched read by document id: at most one document per asked day (ADR-0028).
    const snaps = await this.db.getAll(...days.map((d) => this.ref(projectId, d)));
    return snaps.flatMap((s) => {
      if (!s.exists) return [];
      // Zod drops the storage-only `ttl`.
      const result = CodeHostCallDay.safeParse(s.data());
      return result.success ? [result.data] : [];
    });
  }
}
