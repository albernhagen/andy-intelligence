import { improveRunStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { collections, createFirestore } from "./firestore";
import { FirestoreImproveRunStore } from "./improve-run-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  improveRunStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["ai", "other"]) {
      const existing = await db.collection(collections.improveRuns.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreImproveRunStore(db);
  });
} else {
  describe("ImproveRunStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
