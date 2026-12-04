import type { Firestore } from "@google-cloud/firestore";
import { DependencyBumpState, type DependencyBumpLedger } from "@andy/contracts";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";

/**
 * DependencyBumpLedger on Firestore (AI-518): one document per project,
 * `config/dependencyBumps-{projectId}`, updated in a transaction so two instances can't both
 * start the same bump or pass the daily cap. Server-only (the rules deny every client access).
 */
export class FirestoreDependencyBumpLedger implements DependencyBumpLedger {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own prefix. */
    private readonly prefix = "dependencyBumps",
  ) {}

  private doc(projectId: string) {
    return this.db.collection(CONFIG).doc(`${this.prefix}-${projectId}`);
  }

  async get(projectId: string): Promise<DependencyBumpState | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? DependencyBumpState.parse(data) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: DependencyBumpState | null) => { state: DependencyBumpState; result: T },
  ): Promise<T> {
    const doc = this.doc(projectId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(doc);
      const stored = snap.data();
      const { state, result } = change(stored ? DependencyBumpState.parse(stored) : null);
      tx.set(doc, DependencyBumpState.parse(state));
      return result;
    });
  }
}
