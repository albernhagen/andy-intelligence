import { milestoneReviewStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { collections, createFirestore } from "./index";
import { FirestoreMilestoneReviewStore } from "./milestone-review-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  milestoneReviewStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["p1", "p2"]) {
      const existing = await db.collection(collections.milestoneReviews.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreMilestoneReviewStore(db);
  });
} else {
  describe("MilestoneReviewStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
