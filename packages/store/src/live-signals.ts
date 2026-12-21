import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { type LiveSignal, type LiveSignalReaders, type LiveSignals } from "@andy/contracts";

/** Signals, one per project: the one collection the Firestore rules let a browser read. */
export const LIVE_SIGNALS_PATH = "liveSignals";
/** Who may read the signals, server-only; one document, `all`. */
export const LIVE_SIGNAL_READERS_PATH = "liveSignalReaders";
const READERS_DOC = "all";
/** Signals one readers change restamps at most: one batch (ADR-0028). */
const LIVE_SIGNALS_MAX = 500;

/**
 * LiveSignals on Firestore (AI-841, ADR-0363). `liveSignals/{projectId}` holds only
 * `{ version, readers }` and is the one collection the Firestore rules let a browser read: a
 * signed-in user whose uid is in `readers`. `liveSignalReaders/all` holds `{ readers: { uid:
 * email } }`, server-only like every other collection.
 */
export class FirestoreLiveSignals implements LiveSignals {
  constructor(private readonly db: Firestore) {}

  private signal(projectId: string) {
    return this.db.collection(LIVE_SIGNALS_PATH).doc(projectId);
  }

  private readersDoc() {
    return this.db.collection(LIVE_SIGNAL_READERS_PATH).doc(READERS_DOC);
  }

  private async readers(): Promise<LiveSignalReaders> {
    return parseReaders((await this.readersDoc().get()).get("readers"));
  }

  async publish(projectId: string): Promise<void> {
    const uids = Object.keys(await this.readers()).sort();
    // A blind increment: publishes from both instances all count.
    await this.signal(projectId).set(
      { version: FieldValue.increment(1), readers: uids },
      { merge: true },
    );
  }

  async get(projectId: string): Promise<LiveSignal | null> {
    const snap = await this.signal(projectId).get();
    if (!snap.exists) return null;
    const version: unknown = snap.get("version");
    const readers: unknown = snap.get("readers");
    return {
      version: typeof version === "number" ? version : 0,
      readers: Array.isArray(readers) ? readers.filter((r) => typeof r === "string") : [],
    };
  }

  async updateReaders(
    change: (current: LiveSignalReaders) => LiveSignalReaders | null,
  ): Promise<boolean> {
    const next = await this.db.runTransaction(async (tx) => {
      const current = parseReaders((await tx.get(this.readersDoc())).get("readers"));
      const changed = change(current);
      if (changed) tx.set(this.readersDoc(), { readers: { ...changed } });
      return changed;
    });
    if (!next) return false;
    // Restamp every signal. Two changes racing on two instances can leave one stamp a change
    // behind; the project's next publish stamps the stored readers again.
    const uids = Object.keys(next).sort();
    const docs = await this.db.collection(LIVE_SIGNALS_PATH).select().limit(LIVE_SIGNALS_MAX).get();
    const batch = this.db.batch();
    for (const doc of docs.docs) batch.update(doc.ref, { readers: uids });
    if (!docs.empty) await batch.commit();
    return true;
  }
}

function parseReaders(value: unknown): LiveSignalReaders {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
}
