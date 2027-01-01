import { describe, expect, it } from "vitest";
import type { ReviewDispatch } from "../entities/review-dispatch";
import type { ReviewDispatchLedger } from "../ports/review-dispatch";

const dispatch = (n: number): ReviewDispatch => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  repo: "andy/repo",
  pullNumber: n,
  headSha: "a".repeat(40),
  baseRef: "main",
  attempt: 1,
  runId: null,
  status: "open",
  results: [],
  createdAt: "2026-12-31T10:00:00.000Z",
  endedAt: null,
});

/**
 * `make` must return an empty ledger. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function reviewDispatchLedgerContract(
  name: string,
  make: () => Promise<ReviewDispatchLedger>,
  options: { raceTimeoutMs?: number } = {},
): void {
  describe(`ReviewDispatchLedger contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNullAndNoReviews", async () => {
      const ledger = await make();
      expect(await ledger.get("p")).toBeNull();
      expect(await ledger.getReviews("p", "andy/repo", 1)).toEqual([]);
    });

    it("GivenAnUpdate_WhenRead_ThenOnlyThatProjectHasIt", async () => {
      const ledger = await make();
      const state = {
        dispatches: [dispatch(1)],
        pullsFromMain: [{ repo: "andy/repo", pullNumber: 2 }],
      };
      expect(await ledger.update("p", () => ({ state, result: "ok" }))).toBe("ok");
      expect(await ledger.get("p")).toEqual(state);
      expect(await ledger.get("q")).toBeNull();
    });

    it("GivenOverrides_WhenRead_ThenTheyAreKeptAsWritten", async () => {
      const ledger = await make();
      const at = "2026-12-31T10:00:00.000Z";
      const state = {
        dispatches: [{ ...dispatch(1), reviewers: ["adversarial" as const] }],
        overrides: [
          {
            repo: "andy/repo",
            pullNumber: 1,
            headSha: "a".repeat(40),
            labels: [{ role: "security" as const, accepted: true, at }],
            moved: { tickets: ["AI-1"], at },
          },
        ],
      };
      await ledger.update("p", () => ({ state, result: null }));
      expect(await ledger.get("p")).toEqual(state);
    });

    it(
      "GivenConcurrentUpdates_WhenAllFinish_ThenNoneIsLost",
      async () => {
        const ledger = await make();
        await Promise.all(
          [1, 2, 3, 4, 5].map((n) =>
            ledger.update("p", (s) => ({
              state: { dispatches: [...(s?.dispatches ?? []), dispatch(n)] },
              result: null,
            })),
          ),
        );
        expect((await ledger.get("p"))?.dispatches).toHaveLength(5);
      },
      options.raceTimeoutMs,
    );

    it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
      const ledger = await make();
      const bad = { dispatches: [{ ...dispatch(1), headSha: "main" }] };
      await expect(ledger.update("p", () => ({ state: bad, result: null }))).rejects.toThrow();
      expect(await ledger.get("p")).toBeNull();
    });

    it("GivenReviewsStored_WhenRead_ThenByPullWhateverTheRepoNamesCase", async () => {
      const ledger = await make();
      const review = { role: "security" as const, headSha: "b".repeat(40), body: "### ok" };
      await ledger.putReviews("p", "Andy/Repo", 1, [review]);
      expect(await ledger.getReviews("p", "andy/repo", 1)).toEqual([review]);
      expect(await ledger.getReviews("p", "andy/repo", 2)).toEqual([]);
      expect(await ledger.getReviews("q", "andy/repo", 1)).toEqual([]);
      const ofCommit = { ...review, body: "### commit" };
      await ledger.putReviews("p", "andy/repo", review.headSha, [ofCommit]);
      expect(await ledger.getReviews("p", "Andy/Repo", review.headSha)).toEqual([ofCommit]);
      expect(await ledger.getReviews("p", "andy/repo", 1)).toEqual([review]);
      await ledger.putReviews("p", "andy/repo", 1, []);
      expect(await ledger.getReviews("p", "andy/repo", 1)).toEqual([]);
    });
  });
}
