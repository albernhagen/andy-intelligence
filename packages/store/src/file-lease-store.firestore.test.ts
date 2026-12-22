import { fileLeaseStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import { FILE_LEASES_COLLECTION, FirestoreFileLeaseStore } from "./file-lease-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  fileLeaseStoreContract("firestore (emulator)", async () => {
    await db.recursiveDelete(db.collection(FILE_LEASES_COLLECTION));
    return new FirestoreFileLeaseStore(db);
  });
} else {
  describe("FileLeaseStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
