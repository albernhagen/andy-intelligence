import type { Firestore } from "@google-cloud/firestore";
import { BaselineConfig, WorkTrackerError, type BaselineConfigStore } from "@andy/contracts";

/** The collection, spelled here: importing the `./index` barrel would be a cycle. */
const COLLECTION = "baselineConfigs";

/**
 * BaselineConfigStore on Firestore (AI-582, ADR-0217): `baselineConfigs/{projectId}`, one
 * document per project, written in a transaction that checks `updatedAt` (no lost updates), capped by `BASELINE_CONFIG_LIMITS`. Point reads only: no index, no rules
 * change (server-only data; the rules deny every client access). A new collection: no
 * SCHEMA_VERSION bump.
 */
export class FirestoreBaselineConfigStore implements BaselineConfigStore {
  constructor(private readonly db: Firestore) {}

  private doc(projectId: string) {
    return this.db.collection(COLLECTION).doc(projectId);
  }

  async get(projectId: string): Promise<BaselineConfig | null> {
    const data = (await this.doc(projectId).get()).data();
    return data ? BaselineConfig.parse(data) : null;
  }

  async put(config: BaselineConfig, expectedUpdatedAt: string | null): Promise<BaselineConfig> {
    const parsed = BaselineConfig.parse(config);
    const ref = this.doc(parsed.projectId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const stored = snap.exists ? ((snap.get("updatedAt") as string | undefined) ?? null) : null;
      if (stored !== expectedUpdatedAt) {
        throw new WorkTrackerError(
          "conflict",
          "the platform files configuration changed since it was read",
        );
      }
      tx.set(ref, parsed);
    });
    return parsed;
  }
}
