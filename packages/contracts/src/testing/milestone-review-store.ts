import { describe, expect, it } from "vitest";
import type { MilestoneReview } from "../entities/milestone-review";
import { WorkTrackerError } from "../ports";
import type { MilestoneReviewStore } from "../ports/milestone-review-store";

export const milestoneReview = (over: Partial<MilestoneReview> = {}): MilestoneReview => ({
  projectId: "p1",
  milestoneId: "m1",
  status: "running",
  starts: 1,
  runId: "r1",
  auto: true,
  startedBy: "system",
  startedAt: "2026-12-03T12:00:00.000Z",
  error: null,
  output: null,
  outputRunId: null,
  decisions: {},
  doneBy: null,
  doneAt: null,
  updatedAt: "2026-12-03T12:00:00.000Z",
  ...over,
});

/** `make` must return a store with nothing in it for projects `p1` and `p2`. */
export function milestoneReviewStoreContract(
  name: string,
  make: () => Promise<MilestoneReviewStore>,
): void {
  describe(`MilestoneReviewStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNone", async () => {
      const store = await make();
      expect(await store.get("p1", "m1")).toBeNull();
      expect(await store.listOpen("p1")).toEqual([]);
    });

    it("GivenANewReview_WhenPutAsNew_ThenReadBackInItsProjectOnly", async () => {
      const store = await make();
      expect(await store.put(milestoneReview(), null)).toEqual(milestoneReview());
      expect(await store.get("p1", "m1")).toEqual(milestoneReview());
      expect(await store.get("p2", "m1")).toBeNull();
    });

    it("GivenAStoredReview_WhenPutAsNewAgainOrWithAStaleStamp_ThenConflictAndNothingWritten", async () => {
      const store = await make();
      await store.put(milestoneReview(), null);
      for (const stamp of [null, "2026-12-01T00:00:00.000Z"]) {
        const err = await store
          .put(milestoneReview({ status: "failed" }), stamp)
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(WorkTrackerError);
        expect((err as WorkTrackerError).code).toBe("conflict");
      }
      expect((await store.get("p1", "m1"))?.status).toBe("running");
    });

    it("GivenAStoredReview_WhenPutWithItsStamp_ThenReplaced", async () => {
      const store = await make();
      const first = await store.put(milestoneReview(), null);
      const next = milestoneReview({ status: "done", updatedAt: "2026-12-03T13:00:00.000Z" });
      await store.put(next, first.updatedAt);
      expect(await store.get("p1", "m1")).toEqual(next);
    });

    it("GivenReviewsInEveryStatus_WhenOpenOnesListed_ThenAllButDoneInTheProject", async () => {
      const store = await make();
      for (const [id, status] of [
        ["m1", "running"],
        ["m2", "waiting"],
        ["m3", "failed"],
        ["m4", "done"],
      ] as const) {
        await store.put(milestoneReview({ milestoneId: id, status }), null);
      }
      await store.put(milestoneReview({ projectId: "p2", milestoneId: "m9" }), null);
      const open = (await store.listOpen("p1")).map((r) => r.milestoneId).sort();
      expect(open).toEqual(["m1", "m2", "m3"]);
    });
  });
}
