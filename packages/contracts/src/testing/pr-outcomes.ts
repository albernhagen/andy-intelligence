import { describe, expect, it } from "vitest";
import { MAX_PR_REVIEW_FAILURES } from "../entities/pr-outcomes";
import type { PrOutcomeStore } from "../ports/pr-outcomes";

const D1 = "2026-12-01T00:00:00.000Z";
const END = "2026-12-01T23:59:59.999Z";

/**
 * `make` must return an empty store whose clock is `now`. Run by the fake's test and the
 * Firestore emulator suite, which import it through `exports.gen.ts`; knip doesn't follow it.
 * @public
 */
export function prOutcomeStoreContract(
  name: string,
  make: (now: () => Date) => Promise<PrOutcomeStore>,
): void {
  describe(`PrOutcomeStore contract: ${name}`, () => {
    const clock = new Date("2026-12-02T10:00:00.000Z");
    const fresh = () => make(() => clock);

    it("GivenNothingStored_WhenListed_ThenEmptyAndComplete", async () => {
      const store = await fresh();
      expect(await store.listMergedBetween("ai", D1, END, 10)).toEqual({
        outcomes: [],
        complete: true,
      });
    });

    it("GivenFailuresThenAMerge_WhenListed_ThenTheMergedPrCarriesThem", async () => {
      const store = await fresh();
      await store.noteFailure("ai", "o/r", 7, { ci: true, review: null });
      await store.noteFailure("ai", "o/r", 7, { ci: false, review: "adversarial-review@abc" });
      await store.noteFailure("ai", "o/r", 7, { ci: false, review: "adversarial-review@abc" });
      await store.markMerged("ai", "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");
      await store.markMerged("ai", "o/r", 8, "2026-12-01T13:00:00.000Z", null);

      const { outcomes } = await store.listMergedBetween("ai", D1, END, 10);
      expect(outcomes.find((o) => o.number === 7)).toEqual({
        projectId: "ai",
        repo: "o/r",
        number: 7,
        ciFailed: true,
        reviewFailures: ["adversarial-review@abc"],
        mergedAt: "2026-12-01T12:00:00.000Z",
        ticketKey: "AI-7",
        updatedAt: clock.toISOString(),
      });
      expect(outcomes.find((o) => o.number === 8)).toMatchObject({
        ciFailed: false,
        reviewFailures: [],
        ticketKey: null,
      });
    });

    it("GivenPrsOutsideTheRangeOrProjectOrUnmerged_WhenListed_ThenLeftOut", async () => {
      const store = await fresh();
      await store.markMerged("ai", "o/r", 1, "2026-11-30T23:59:59.000Z", "AI-1");
      await store.markMerged("ai", "o/r", 2, "2026-12-02T00:00:00.000Z", "AI-2");
      await store.markMerged("medi", "o/m", 3, "2026-12-01T05:00:00.000Z", "MEDI-3");
      await store.noteFailure("ai", "o/r", 4, { ci: true, review: null });
      expect((await store.listMergedBetween("ai", D1, END, 10)).outcomes).toEqual([]);
    });

    it("GivenMoreMergesThanTheLimit_WhenListed_ThenIncomplete", async () => {
      const store = await fresh();
      for (const n of [1, 2, 3]) {
        await store.markMerged("ai", "o/r", n, `2026-12-01T0${n}:00:00.000Z`, `AI-${n}`);
      }
      const read = await store.listMergedBetween("ai", D1, END, 2);
      expect(read.complete).toBe(false);
      expect(read.outcomes.map((o) => o.number)).toEqual([3, 2]);
    });

    it("GivenMergesOfSeveralProjects_WhenLatestListed_ThenNewestFirstAndUnmergedLeftOut", async () => {
      const store = await fresh();
      await store.markMerged("ai", "o/r", 1, "2026-11-30T10:00:00.000Z", "AI-1");
      await store.markMerged("medi", "o/m", 2, "2026-12-01T10:00:00.000Z", "MEDI-2");
      await store.noteFailure("ai", "o/r", 3, { ci: true, review: null });
      const read = await store.listLatestMerged(10);
      expect(read.complete).toBe(true);
      expect(read.outcomes.map((o) => [o.projectId, o.number])).toEqual([
        ["medi", 2],
        ["ai", 1],
      ]);
    });

    it("GivenMoreMergesThanTheLimit_WhenLatestListed_ThenTheNewestAndIncomplete", async () => {
      const store = await fresh();
      for (const n of [1, 2, 3]) {
        await store.markMerged("ai", "o/r", n, `2026-12-01T0${n}:00:00.000Z`, `AI-${n}`);
      }
      const read = await store.listLatestMerged(2);
      expect(read.complete).toBe(false);
      expect(read.outcomes.map((o) => o.number)).toEqual([3, 2]);
    });

    it("GivenManyReviewFailures_WhenNoted_ThenTheRecordKeepsAtMostTheCap", async () => {
      const store = await fresh();
      for (let i = 0; i <= MAX_PR_REVIEW_FAILURES; i++) {
        await store.noteFailure("ai", "o/r", 9, { ci: false, review: `security-review@${i}` });
      }
      await store.markMerged("ai", "o/r", 9, "2026-12-01T12:00:00.000Z", "AI-9");
      const [o] = (await store.listMergedBetween("ai", D1, END, 10)).outcomes;
      expect(o?.reviewFailures).toHaveLength(MAX_PR_REVIEW_FAILURES);
    });

    it("GivenAFullReviewList_WhenACiFailureIsNoted_ThenItStillCounts", async () => {
      const store = await fresh();
      for (let i = 0; i < MAX_PR_REVIEW_FAILURES; i++) {
        await store.noteFailure("ai", "o/r", 9, { ci: false, review: `security-review@${i}` });
      }
      await store.noteFailure("ai", "o/r", 9, { ci: true, review: "security-review@late" });
      await store.markMerged("ai", "o/r", 9, "2026-12-01T12:00:00.000Z", "AI-9");
      const [o] = (await store.listMergedBetween("ai", D1, END, 10)).outcomes;
      expect(o).toMatchObject({ ciFailed: true });
      expect(o?.reviewFailures).toHaveLength(MAX_PR_REVIEW_FAILURES);
    });

    it("GivenAMergedPr_WhenMarkedMergedAgainLater_ThenItKeepsTheFirstMergeTime", async () => {
      // A redelivery after midnight must not move the PR to another day (ADR-0229).
      const store = await fresh();
      await store.markMerged("ai", "o/r", 9, "2026-12-01T23:59:00.000Z", "AI-9");
      await store.markMerged("ai", "o/r", 9, "2026-12-02T00:01:00.000Z", "AI-9");
      const [o] = (await store.listMergedBetween("ai", D1, END, 10)).outcomes;
      expect(o?.mergedAt).toBe("2026-12-01T23:59:00.000Z");
    });
  });
}
