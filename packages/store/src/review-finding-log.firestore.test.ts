import { ReviewerRole, type ReviewVerdict } from "@andy/contracts";
import { reviewFindingLogContract, reviewVerdict } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreReviewFindingLog, REVIEW_VERDICT_READ_MAX } from "./review-finding-log";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  const empty = async () => {
    const existing = await db.collection("reviewVerdicts").get();
    await Promise.all(existing.docs.map((d) => d.ref.delete()));
    return new FirestoreReviewFindingLog(db);
  };
  reviewFindingLogContract("firestore (emulator)", empty);

  describe("FirestoreReviewFindingLog (AI-957)", () => {
    const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();

    it("GivenEveryReviewerRole_WhenOnePullIsRead_ThenEachRolesVerdictIsRead", async () => {
      const log = await empty();
      for (const reviewer of ReviewerRole.options) {
        await log.recordVerdict(reviewVerdict({ reviewer, recordedAt: at(1) }), 100);
      }
      const read = await log.forPull("ai", "albernhagen/andy-intelligence", 1);
      expect(read.map((f) => f.reviewer).sort()).toEqual([...ReviewerRole.options].sort());
    });

    it("GivenALogPastTheReadGuard_WhenOneMoreIsRecorded_ThenItLogsTheGuardAndStillPrunesWhatItRead", async () => {
      const log = await empty();
      // Written straight to the store: recordVerdict never lets a project grow this large.
      const past = REVIEW_VERDICT_READ_MAX + 5;
      const batch = db.batch();
      for (let n = 1; n <= past; n++) {
        const v: ReviewVerdict = reviewVerdict({ pullNumber: n, recordedAt: at(n) });
        batch.set(db.collection("reviewVerdicts").doc(`seed-${n}`), v);
      }
      await batch.commit();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      await log.recordVerdict(
        reviewVerdict({ pullNumber: past + 1, recordedAt: at(past + 1) }),
        100,
      );

      const left = (await db.collection("reviewVerdicts").where("projectId", "==", "ai").get())
        .size;
      // The prune reads at most the guard: it keeps 80 of those, and the rest it never read.
      expect(left).toBeLessThan(past);
      expect(await log.forPull("ai", "albernhagen/andy-intelligence", past + 1)).toHaveLength(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("hit its guard"));
      error.mockRestore();
    });
  });
} else {
  describe("ReviewFindingLog contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
