import { modelCatalogStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreModelCatalogStore, MODEL_CATALOG_DOC } from "./model-catalog-store";
import { SETTINGS_COLLECTION } from "./spend-caps-store";

// Runs only against the Firestore emulator: `pnpm test:firestore` (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  modelCatalogStoreContract("firestore (emulator)", async (now) => {
    await db.collection(SETTINGS_COLLECTION).doc(MODEL_CATALOG_DOC).delete();
    return new FirestoreModelCatalogStore(db, now);
  });
} else {
  describe("ModelCatalogStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
