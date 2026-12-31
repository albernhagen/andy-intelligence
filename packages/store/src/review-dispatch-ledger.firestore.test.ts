import { reviewDispatchLedgerContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreReviewDispatchLedger } from "./review-dispatch-ledger";

// Runs only against the Firestore emulator: `pnpm test:firestore` (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  reviewDispatchLedgerContract(
    "firestore (emulator)",
    async () => new FirestoreReviewDispatchLedger(db, `reviewDispatches-${crypto.randomUUID()}`),
    { raceTimeoutMs: 30_000 },
  );
} else {
  describe("ReviewDispatchLedger contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
