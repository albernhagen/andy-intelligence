import type { Firestore } from "@google-cloud/firestore";
import { CatchUpState, type CatchUpLedger } from "@andy/contracts";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";

/**
 * CatchUpLedger on Firestore (AI-522): one document per project, `config/catchUps-{projectId}`,
 * updated in a transaction so two instances can't both open the same catch-up or pass the daily
 * cap. Server-only (the rules deny every client access).
 */
export class FirestoreCatchUpLedger implements CatchUpLedger {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own prefix. */
    private readonly prefix = "catchUps",
  ) {}

  private doc(projectId: string) {
    return this.db.collection(CONFIG).doc(`${this.prefix}-${projectId}`);
  }

  async get(projectId: string): Promise<CatchUpState | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? CatchUpState.parse(data) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: CatchUpState | null) => { state: CatchUpState; result: T },
  ): Promise<T> {
    const doc = this.doc(projectId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(doc);
      const stored = snap.data();
      const { state, result } = change(stored ? CatchUpState.parse(stored) : null);
      tx.set(doc, CatchUpState.parse(state));
      return result;
    });
  }
}
