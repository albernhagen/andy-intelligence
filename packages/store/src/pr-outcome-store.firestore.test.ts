import { prOutcomeStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestorePrOutcomeStore, PR_OUTCOMES_COLLECTION } from "./pr-outcome-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  prOutcomeStoreContract("firestore (emulator)", async (now) => {
    await db.recursiveDelete(db.collection(PR_OUTCOMES_COLLECTION));
    return new FirestorePrOutcomeStore(db, now);
  });
} else {
  describe("PrOutcomeStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
