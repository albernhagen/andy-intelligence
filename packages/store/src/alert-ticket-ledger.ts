import type { Firestore } from "@google-cloud/firestore";
import { AlertTicketState, type AlertTicketLedger } from "@andy/contracts";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";

/**
 * AlertTicketLedger on Firestore (AI-1347): one document per project,
 * `config/alertTickets-{projectId}`, updated in a transaction so two instances can't both open a
 * ticket for one alert policy or pass the daily cap. Server-only (the rules deny every client).
 */
export class FirestoreAlertTicketLedger implements AlertTicketLedger {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own prefix. */
    private readonly prefix = "alertTickets",
  ) {}

  private doc(projectId: string) {
    return this.db.collection(CONFIG).doc(`${this.prefix}-${projectId}`);
  }

  async get(projectId: string): Promise<AlertTicketState | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? AlertTicketState.parse(data) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: AlertTicketState | null) => { state: AlertTicketState; result: T },
  ): Promise<T> {
    const doc = this.doc(projectId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(doc);
      const stored = snap.data();
      const { state, result } = change(stored ? AlertTicketState.parse(stored) : null);
      tx.set(doc, AlertTicketState.parse(state));
      return result;
    });
  }
}
