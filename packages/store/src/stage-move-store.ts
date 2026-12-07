import type { Firestore } from "@google-cloud/firestore";
import { MAX_STAGE_MOVE_BATCH, StoredStageMoves, type StageMoveStore } from "@andy/contracts";

/**
 * `ticketStageMoves/{projectId}|{ticketId}`: server-only, like every collection (the rules deny
 * all client access). A new collection of derived data: nothing to migrate, no SCHEMA_VERSION.
 */
export const STAGE_MOVES_COLLECTION = "ticketStageMoves";

/** Each part percent-encoded: no "/" (not allowed in a document id) and no "|" inside a part. */
export const stageMovesDocId = (projectId: string, ticketId: string) =>
  `${encodeURIComponent(projectId)}|${encodeURIComponent(ticketId)}`;

/** Firestore reads by id per `getAll` and writes per batch. */
const CHUNK = 300;

/**
 * A stored record, or null when it doesn't parse: derived data has no schema version (`_v`), so
 * a record of an older shape reads as missing and is rebuilt from the ticket's history. Parsed
 * here rather than through `zodConverter` from `./index`, which re-exports this file (a cycle).
 */
function parsed(id: string, data: unknown): StoredStageMoves | null {
  const result = StoredStageMoves.safeParse(data);
  if (result.success) return result.data;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "ticket stage moves record doesn't parse; it is rebuilt",
      component: "stage-move-store",
      id,
    }),
  );
  return null;
}

/** StageMoveStore on Firestore (AI-625, ADR-0228). */
export class FirestoreStageMoveStore implements StageMoveStore {
  constructor(private readonly db: Firestore) {}

  private records() {
    return this.db.collection(STAGE_MOVES_COLLECTION);
  }

  async get(projectId: string, ticketIds: readonly string[]): Promise<StoredStageMoves[]> {
    if (ticketIds.length > MAX_STAGE_MOVE_BATCH) throw new Error("too many tickets asked");
    const out: StoredStageMoves[] = [];
    for (let i = 0; i < ticketIds.length; i += CHUNK) {
      const refs = ticketIds
        .slice(i, i + CHUNK)
        .map((id) => this.records().doc(stageMovesDocId(projectId, id)));
      for (const snap of await this.db.getAll(...refs)) {
        const record = snap.exists ? parsed(snap.id, snap.data()) : null;
        if (record) out.push(record);
      }
    }
    return out;
  }

  async put(records: readonly StoredStageMoves[]): Promise<void> {
    if (records.length > MAX_STAGE_MOVE_BATCH) throw new Error("too many records");
    const parsed = records.map((r) => StoredStageMoves.parse(r));
    for (let i = 0; i < parsed.length; i += CHUNK) {
      const batch = this.db.batch();
      for (const r of parsed.slice(i, i + CHUNK)) {
        batch.set(this.records().doc(stageMovesDocId(r.projectId, r.ticketId)), r);
      }
      await batch.commit();
    }
  }
}
