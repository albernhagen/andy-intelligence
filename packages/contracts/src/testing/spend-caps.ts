import { describe, expect, it } from "vitest";
import { DEFAULT_SPEND_CAPS, type HostingCost, type SpendCaps } from "../entities/spend-caps";
import type { SpendCapsStore } from "../ports/spend-caps";

/**
 * `make` must return an empty store whose clock is `now`.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function spendCapsStoreContract(
  name: string,
  make: (now: () => Date) => Promise<SpendCapsStore>,
): void {
  describe(`SpendCapsStore contract: ${name}`, () => {
    let clock = new Date("2026-11-21T10:00:00.000Z");
    const fresh = () => {
      clock = new Date("2026-11-21T10:00:00.000Z");
      return make(() => clock);
    };
    const caps = (dailyMicroUsd: number): SpendCaps => ({ ...DEFAULT_SPEND_CAPS, dailyMicroUsd });
    const isConflict = (err: unknown) => (err as { code?: string }).code === "conflict";

    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await fresh()).getGlobal()).toBeNull();
    });

    it("GivenNothingStored_WhenPutWithNull_ThenStoredAndStamped", async () => {
      const store = await fresh();
      const saved = await store.putGlobal(caps(1_000_000), null);
      expect(saved).toEqual({ ...caps(1_000_000), updatedAt: clock.toISOString() });
      expect(await store.getGlobal()).toEqual(saved);
    });

    it("GivenStoredCaps_WhenPutWithTheStampRead_ThenReplacedWithALaterStamp", async () => {
      const store = await fresh();
      const first = await store.putGlobal(caps(1_000_000), null);
      // Same clock: the stamp still moves on, so a stale read can't match it.
      const second = await store.putGlobal(caps(2_000_000), first.updatedAt);
      expect(second.dailyMicroUsd).toBe(2_000_000);
      expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
      expect(await store.getGlobal()).toEqual(second);
    });

    it("GivenStoredCaps_WhenPutWithAStaleOrNullStamp_ThenConflictAndNothingWritten", async () => {
      const store = await fresh();
      const first = await store.putGlobal(caps(1_000_000), null);
      clock = new Date(clock.getTime() + 60_000);
      const second = await store.putGlobal(caps(2_000_000), first.updatedAt);
      for (const stale of [first.updatedAt, null, "2026-11-21T09:00:00.000Z"]) {
        await expect(store.putGlobal(caps(3_000_000), stale)).rejects.toSatisfy(isConflict);
      }
      expect(await store.getGlobal()).toEqual(second);
    });

    it("GivenNothingStored_WhenPutWithAStamp_ThenConflict", async () => {
      const store = await fresh();
      await expect(store.putGlobal(caps(1_000_000), "2026-11-21T10:00:00.000Z")).rejects.toSatisfy(
        isConflict,
      );
      expect(await store.getGlobal()).toBeNull();
    });

    it("GivenAFractionOrNegative_WhenPut_ThenRejectedAndNothingWritten", async () => {
      const store = await fresh();
      await expect(store.putGlobal(caps(1.5), null)).rejects.toThrow();
      await expect(store.putGlobal(caps(-1), null)).rejects.toThrow();
      expect(await store.getGlobal()).toBeNull();
    });

    // AI-1351: the latest hosting cost report.
    const report = (month: string, costMicroUsd: number, reportedAt: string): HostingCost => ({
      month,
      costMicroUsd,
      budgetMicroUsd: 10_000_000,
      reportedAt,
    });

    it("GivenNoHostingReport_WhenRead_ThenNull", async () => {
      expect(await (await fresh()).getHostingCost()).toBeNull();
    });

    it("GivenReportsInOrder_WhenPut_ThenTheLatestIsKept", async () => {
      const store = await fresh();
      expect(
        await store.putHostingCost(report("2026-12", 4_000_000, "2026-12-28T10:00:00.000Z")),
      ).toBe(true);
      const later = report("2026-12", 4_700_000, "2026-12-29T10:00:00.000Z");
      expect(await store.putHostingCost(later)).toBe(true);
      expect(await store.getHostingCost()).toEqual(later);
    });

    it("GivenALaterReport_WhenAnOlderOneArrives_ThenItIsIgnored", async () => {
      const store = await fresh();
      const kept = report("2027-01", 100_000, "2027-01-01T12:00:00.000Z");
      await store.putHostingCost(kept);
      expect(
        await store.putHostingCost(report("2026-12", 5_000_000, "2027-01-01T13:00:00.000Z")),
      ).toBe(false);
      expect(
        await store.putHostingCost(report("2027-01", 50_000, "2027-01-01T11:00:00.000Z")),
      ).toBe(false);
      expect(await store.getHostingCost()).toEqual(kept);
    });

    it("GivenAFractionalCost_WhenPut_ThenRejectedAndNothingWritten", async () => {
      const store = await fresh();
      await expect(
        store.putHostingCost(report("2026-12", 1.5, "2026-12-29T10:00:00.000Z")),
      ).rejects.toThrow();
      expect(await store.getHostingCost()).toBeNull();
    });
  });
}
