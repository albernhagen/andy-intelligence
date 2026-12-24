import { describe, expect, it } from "vitest";
import { NO_COST, type CostTotals } from "../entities/cost";
import type { TicketCostStore } from "../ports/ticket-costs";

/**
 * `make` must return an empty store whose clock is `now`.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function ticketCostStoreContract(
  name: string,
  make: (now: () => Date) => Promise<TicketCostStore>,
): void {
  describe(`TicketCostStore contract: ${name}`, () => {
    const clock = new Date("2026-12-01T10:00:00.000Z");
    const fresh = () => make(() => clock);
    const totals = (completedRuns: number, paidCostUsd = 0): CostTotals => ({
      ...NO_COST,
      completedRuns,
      paidCostUsd,
      tokensIn: completedRuns * 1000,
    });

    it("GivenNothingStored_WhenRead_ThenEmptyAndNotBuilt", async () => {
      const store = await fresh();
      expect(await store.list("ai", 10)).toEqual([]);
      expect(await store.getBuild("ai")).toBeNull();
    });

    it("GivenAPut_WhenListed_ThenTheTotalsAreStampedAndScopedToTheProject", async () => {
      const store = await fresh();
      expect(await store.put("ai", "t1", totals(2, 0.5))).toBe(true);
      await store.put("medi", "t9", totals(1));
      expect(await store.list("ai", 10)).toEqual([
        { ...totals(2, 0.5), projectId: "ai", ticketId: "t1", updatedAt: clock.toISOString() },
      ]);
    });

    it("GivenPutsOverTime_WhenListedUpdatedSince_ThenOnlyThatProjectsLaterOnesComeBack", async () => {
      let at = Date.parse("2026-12-01T10:00:00.000Z");
      const store = await make(() => new Date(at));
      await store.put("ai", "old", totals(1));
      at += 60_000;
      const since = new Date(at).toISOString();
      await store.put("ai", "new", totals(1));
      await store.put("medi", "other", totals(1));
      const read = await store.listUpdatedSince("ai", since, 10);
      expect(read.complete).toBe(true);
      expect(read.costs.map((c) => c.ticketId)).toEqual(["new"]);
      expect((await store.listUpdatedSince("ai", since, 2)).complete).toBe(false);
    });

    it("GivenStoredTotals_WhenAPutCountsAsManyOrMoreTasks_ThenItReplacesThem", async () => {
      const store = await fresh();
      await store.put("ai", "t1", totals(2, 0.5));
      expect(await store.put("ai", "t1", totals(2, 0.75))).toBe(true);
      expect(await store.put("ai", "t1", totals(3, 1))).toBe(true);
      expect((await store.list("ai", 10))[0]).toMatchObject(totals(3, 1));
    });

    it("GivenStoredTotals_WhenAPutCountsFewerTasks_ThenItIsDropped", async () => {
      const store = await fresh();
      await store.put("ai", "t1", totals(3, 1));
      expect(await store.put("ai", "t1", totals(2, 0.5))).toBe(false);
      expect((await store.list("ai", 10))[0]).toMatchObject(totals(3, 1));
    });

    it("GivenStoredTotals_WhenAPutCountsAsManyTasksButMoreUnknown_ThenItIsDropped", async () => {
      const store = await fresh();
      await store.put("ai", "t1", { ...totals(2, 1), unknownRuns: 0 });
      expect(await store.put("ai", "t1", { ...totals(2, 0.5), unknownRuns: 1 })).toBe(false);
      expect((await store.list("ai", 10))[0]).toMatchObject({ paidCostUsd: 1, unknownRuns: 0 });
      expect(await store.put("ai", "t1", { ...totals(2, 0.5), unknownRuns: 1 })).toBe(false);
      await store.put("ai", "t2", { ...totals(2, 0.5), unknownRuns: 1 });
      expect(await store.put("ai", "t2", { ...totals(2, 1), unknownRuns: 0 })).toBe(true);
    });

    it("GivenRacingPutsForOneTicket_WhenAllSettle_ThenTheOneCountingMostTasksIsStored", async () => {
      const store = await fresh();
      await Promise.all([3, 1, 5, 2, 4].map((n) => store.put("ai", "t1", totals(n))));
      expect((await store.list("ai", 10))[0]?.completedRuns).toBe(5);
    });

    it("GivenMoreRecordsThanTheLimit_WhenListed_ThenAtMostTheLimit", async () => {
      const store = await fresh();
      await Promise.all(["t1", "t2", "t3"].map((t) => store.put("ai", t, totals(1))));
      expect(await store.list("ai", 2)).toHaveLength(2);
      expect(await store.list("ai", 4)).toHaveLength(3);
    });

    it("GivenAProjectMarkedBuilt_WhenItsBuildIsRead_ThenReturnedForThatProjectOnly", async () => {
      const store = await fresh();
      const build = await store.markBuilt("ai", false);
      expect(build).toEqual({ projectId: "ai", builtAt: clock.toISOString(), complete: false });
      expect(await store.getBuild("ai")).toEqual(build);
      expect(await store.getBuild("medi")).toBeNull();
      expect((await store.markBuilt("ai", true)).complete).toBe(true);
      expect((await store.getBuild("ai"))?.complete).toBe(true);
    });

    it("GivenInvalidTotals_WhenPut_ThenRejectedAndNothingStored", async () => {
      const store = await fresh();
      await expect(store.put("ai", "t1", { ...totals(1), tokensIn: -1 })).rejects.toThrow();
      expect(await store.list("ai", 10)).toEqual([]);
    });
  });
}
