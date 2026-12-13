import { gunzipSync, gzipSync } from "node:zlib";
import type { Firestore } from "@google-cloud/firestore";
import { StoredTicketSnapshot, type TicketSnapshotStore } from "@andy/contracts";

/**
 * `ticketSnapshots/{projectId}` holds a project's snapshot's head; its tickets are gzipped JSON
 * cut into parts in `ticketSnapshots/{projectId}/parts/{generation}-{n}` (AI-903, ADR-0302), so
 * a 1,000-ticket project loads in about two reads. Server-only, like every collection (the rules
 * deny all client access). Derived data: nothing to migrate, no SCHEMA_VERSION; a snapshot that
 * doesn't parse reads as missing and the next full read replaces it.
 */
export const TICKET_SNAPSHOTS_COLLECTION = "ticketSnapshots";
const PARTS = "parts";
/** Bytes per part: under Firestore's 1 MiB document limit with room for the field names. */
export const SNAPSHOT_PART_BYTES = 900_000;
/** Parts one snapshot may use (about 7 MB gzipped); past it the snapshot isn't stored. */
export const MAX_SNAPSHOT_PARTS = 8;

interface HeadDoc {
  projectId: string;
  newest: string;
  fullReadAt: string;
  savedAt: string;
  /** Names this snapshot's parts, so a newer one never mixes with an older one's. */
  generation: string;
  parts: number;
}

const docId = (projectId: string) => encodeURIComponent(projectId);
const partId = (generation: string, n: number) => `${generation}-${n}`;

function warn(message: string, projectId: string, error?: unknown): void {
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message,
      component: "ticket-snapshot-store",
      projectId,
      ...(error === undefined
        ? {}
        : {
            error: (error instanceof Error ? error.message : JSON.stringify(error)).slice(0, 300),
          }),
    }),
  );
}

function isHead(data: unknown): data is HeadDoc {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return (
    typeof d.generation === "string" &&
    typeof d.parts === "number" &&
    Number.isInteger(d.parts) &&
    d.parts >= 1 &&
    d.parts <= MAX_SNAPSHOT_PARTS
  );
}

/** TicketSnapshotStore on Firestore. */
export class FirestoreTicketSnapshotStore implements TicketSnapshotStore {
  constructor(
    private readonly db: Firestore,
    /** A new generation id per put; tests pass their own. */
    private readonly newGeneration: () => string = () =>
      `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  ) {}

  private head(projectId: string) {
    return this.db.collection(TICKET_SNAPSHOTS_COLLECTION).doc(docId(projectId));
  }

  /**
   * The head and its parts in one read-only transaction: one point in time, so a put committing
   * between them can't leave this reader with a head whose parts are already gone.
   */
  async get(projectId: string): Promise<StoredTicketSnapshot | null> {
    const read = await this.db.runTransaction(
      async (tx) => {
        const head = await tx.get(this.head(projectId));
        if (!head.exists) return { head: null, parts: [] };
        const data = head.data();
        if (!isHead(data)) return { head: "invalid" as const, parts: [] };
        const refs = Array.from({ length: data.parts }, (_, n) =>
          this.head(projectId).collection(PARTS).doc(partId(data.generation, n)),
        );
        return { head: data, parts: await tx.getAll(...refs) };
      },
      { readOnly: true },
    );
    if (read.head === null) return null;
    if (read.head === "invalid") {
      warn("stored ticket snapshot head doesn't parse; read in full instead", projectId);
      return null;
    }
    const data = read.head;
    try {
      const bytes = read.parts.map((p) => {
        const value: unknown = p.get("data");
        if (!p.exists || !(value instanceof Uint8Array)) throw new Error(`part ${p.id} missing`);
        return Buffer.from(value);
      });
      const tickets: unknown = JSON.parse(gunzipSync(Buffer.concat(bytes)).toString("utf8"));
      const parsed = StoredTicketSnapshot.safeParse({
        projectId: data.projectId,
        tickets,
        newest: data.newest,
        fullReadAt: data.fullReadAt,
        savedAt: data.savedAt,
      });
      if (parsed.success) return parsed.data;
      warn("stored ticket snapshot doesn't parse; read in full instead", projectId);
      return null;
    } catch (err) {
      warn("stored ticket snapshot unreadable; read in full instead", projectId, err);
      return null;
    }
  }

  async put(snapshot: StoredTicketSnapshot): Promise<void> {
    const parsed = StoredTicketSnapshot.parse(snapshot);
    const zipped = gzipSync(Buffer.from(JSON.stringify(parsed.tickets), "utf8"));
    const parts = Math.max(1, Math.ceil(zipped.length / SNAPSHOT_PART_BYTES));
    if (parts > MAX_SNAPSHOT_PARTS) {
      throw new Error(`ticket snapshot too big to store: ${zipped.length} bytes gzipped`);
    }
    const headRef = this.head(parsed.projectId);
    const generation = this.newGeneration();
    // One transaction: it reads the head it replaces, so two instances storing at once take
    // turns, and each deletes the parts of the snapshot it actually replaced. A reader never
    // sees a head without its parts, and no part outlives its head.
    await this.db.runTransaction(async (tx) => {
      const old = (await tx.get(headRef)).data();
      for (let n = 0; n < parts; n++) {
        const slice = zipped.subarray(n * SNAPSHOT_PART_BYTES, (n + 1) * SNAPSHOT_PART_BYTES);
        tx.set(headRef.collection(PARTS).doc(partId(generation, n)), { data: slice });
      }
      const head: HeadDoc = {
        projectId: parsed.projectId,
        newest: parsed.newest,
        fullReadAt: parsed.fullReadAt,
        savedAt: parsed.savedAt,
        generation,
        parts,
      };
      tx.set(headRef, head);
      if (isHead(old) && old.generation !== generation) {
        for (let n = 0; n < old.parts; n++) {
          tx.delete(headRef.collection(PARTS).doc(partId(old.generation, n)));
        }
      }
    });
  }
}
