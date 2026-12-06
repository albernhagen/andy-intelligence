import type { Firestore } from "@google-cloud/firestore";
import { BaselineConfig, type BaselineConfigStore } from "@andy/contracts";

/** The collection, spelled here: importing the `./index` barrel would be a cycle. */
const COLLECTION = "baselineConfigs";

/**
 * BaselineConfigStore on Firestore (AI-582, ADR-0217): `baselineConfigs/{projectId}`, one
 * document per project, capped by `BASELINE_CONFIG_LIMITS`. Point reads only: no index, no rules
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

  async put(config: BaselineConfig): Promise<BaselineConfig> {
    const parsed = BaselineConfig.parse(config);
    await this.doc(parsed.projectId).set(parsed);
    return parsed;
  }
}
