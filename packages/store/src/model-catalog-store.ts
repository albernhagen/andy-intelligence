import type { Firestore } from "@google-cloud/firestore";
import {
  ModelCatalog,
  StoredModelCatalog,
  WorkTrackerError,
  nextSpendCapsStamp,
  type ModelCatalogStore,
} from "@andy/contracts";
import { zodConverter } from "./firestore";
import { SETTINGS_COLLECTION } from "./spend-caps-store";

/** `settings/modelCatalog` (AI-477): server-only; a new document, no SCHEMA_VERSION bump. */
export const MODEL_CATALOG_DOC = "modelCatalog";

/** ModelCatalogStore on Firestore. One document; every read is one get. */
export class FirestoreModelCatalogStore implements ModelCatalogStore {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private doc() {
    return this.db
      .collection(SETTINGS_COLLECTION)
      .withConverter(zodConverter(StoredModelCatalog))
      .doc(MODEL_CATALOG_DOC);
  }

  async get(): Promise<StoredModelCatalog | null> {
    return (await this.doc().get()).data() ?? null;
  }

  async put(catalog: ModelCatalog, ifUpdatedAt: string | null): Promise<StoredModelCatalog> {
    const parsed = ModelCatalog.parse(catalog);
    const ref = this.doc();
    return this.db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data()?.updatedAt ?? null;
      if (current !== ifUpdatedAt) {
        throw new WorkTrackerError("conflict", "the model catalog changed since it was read");
      }
      const next = StoredModelCatalog.parse({
        ...parsed,
        updatedAt: nextSpendCapsStamp(current, this.now()),
      });
      tx.set(ref, next);
      return next;
    });
  }
}
