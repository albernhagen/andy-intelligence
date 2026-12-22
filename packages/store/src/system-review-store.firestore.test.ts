import {
  systemReviewStoreContract,
  systemReviewSummaryStoreContract,
} from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { collections, createFirestore } from "./firestore";
import {
  FirestoreSystemReviewStore,
  FirestoreSystemReviewSummaryStore,
} from "./system-review-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  systemReviewStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["p1", "p2"]) {
      const existing = await db.collection(collections.systemReviews.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreSystemReviewStore(db);
  });
  systemReviewSummaryStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["p1", "p2"]) {
      const existing = await db.collection(collections.systemReviewSummaries.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreSystemReviewSummaryStore(db);
  });
} else {
  describe("SystemReviewStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
