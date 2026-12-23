import { changeRecordStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { FirestoreChangeRecordStore } from "./change-record-store";
import { collections, createFirestore } from "./firestore";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  changeRecordStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["ai", "other"]) {
      const existing = await db.collection(collections.changeRecords.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreChangeRecordStore(db);
  });
} else {
  describe("ChangeRecordStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
