import type { IdeaReview } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreIdeaReviewStore } from "./idea-reviews";

// The in-memory fake runs the same cases (packages/contracts/src/fakes/idea-reviews.test.ts).
const review = (projectId: string, summary: string): IdeaReview => ({
  projectId,
  at: "2026-12-27T10:00:00.000Z",
  by: "autopilot",
  status: "done",
  failure: null,
  summary,
  recommendations: [{ ticketId: "t1", key: "AI-1", move: "up_next", reason: "Fits M2." }],
  ideaCount: 3,
  leftOut: 0,
  fingerprint: "abc",
  runId: null,
});

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  let n = 0;
  const make = () => new FirestoreIdeaReviewStore(db, `idea-review-test-${Date.now()}-${n++}`);

  describe("IdeaReviewStore: firestore (emulator)", () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await make().get("ai")).toBeNull();
    });

    it("GivenTwoReviews_WhenRead_ThenTheLatestPerProject", async () => {
      const store = make();
      await store.put(review("ai", "first"));
      await store.put(review("ai", "second"));
      await store.put(review("medi", "other"));
      expect(await store.get("ai")).toEqual(review("ai", "second"));
      expect((await store.get("medi"))?.summary).toBe("other");
    });
  });
} else {
  describe("IdeaReviewStore: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
