import type { Firestore } from "@google-cloud/firestore";
import { AutopilotLogState, type AutopilotLog } from "@andy/contracts";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";

/**
 * AutopilotLog on Firestore (AI-717, ADR-0247): one document per project,
 * `config/autopilot-{projectId}`, updated in a transaction so two instances can't both pass the
 * daily cap or both undo one action. Server-only (the rules deny every client access).
 */
export class FirestoreAutopilotLog implements AutopilotLog {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own prefix. */
    private readonly prefix = "autopilot",
  ) {}

  private doc(projectId: string) {
    return this.db.collection(CONFIG).doc(`${this.prefix}-${projectId}`);
  }

  async get(projectId: string): Promise<AutopilotLogState | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? AutopilotLogState.parse(data) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: AutopilotLogState | null) => { state: AutopilotLogState; result: T },
  ): Promise<T> {
    const doc = this.doc(projectId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(doc);
      const stored = snap.data();
      const { state, result } = change(stored ? AutopilotLogState.parse(stored) : null);
      tx.set(doc, AutopilotLogState.parse(state));
      return result;
    });
  }
}
