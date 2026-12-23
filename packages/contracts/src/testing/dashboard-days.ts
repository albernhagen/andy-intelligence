import { describe, expect, it } from "vitest";
import type { DashboardCost } from "../entities/dashboard";
import type { StoredRunDay } from "../entities/dashboard-days";
import type { DashboardDayStore } from "../ports/dashboard-days";

const D1 = "2026-12-01T00:00:00.000Z";
const D2 = "2026-12-02T00:00:00.000Z";

const cost = (runs: number): DashboardCost => ({
  runs,
  unknownCostRuns: 0,
  noUsageRuns: 0,
  priceUnknownRuns: 0,
  estimatedCostUsd: runs,
  tokensIn: runs * 100,
  tokensOut: runs * 10,
  turns: runs,
  cappedTurns: 0,
  quotaDelta: { "5h": null, weekly: null },
});

/** A day's record with `runs` tasks, read `readAt` minutes after D2. */
const runDay = (projectId: string, day: string, runs: number, readAt = 0): StoredRunDay => ({
  projectId,
  day,
  readAt: new Date(Date.parse(D2) + readAt * 60_000).toISOString(),
  dirtyAt: null,
  complete: true,
  ciGreenFirstTry: { green: 0, known: 0 },
  reviewBlockers: 0,
  cost: cost(runs),
  byStep: [{ ...cost(runs), step: "build" }],
  bySize: [{ ...cost(runs), size: "M" }],
  agentMinutes: runs,
  failedByCause: {},
  outcomes: { mergedPrs: 0, agentPrsMerged: 0, agentPrsNoHandCommit: 0, reverts: 0 },
  expensiveRuns: runs
    ? [
        {
          id: `r${runs}`,
          projectId,
          ticketId: null,
          verifyTicketIds: ["t1"],
          step: "verify",
          costUsd: runs,
          costIsEstimate: false,
          endedAt: day,
        },
      ]
    : [],
});

/**
 * `make` must return an empty store. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function dashboardDayStoreContract(
  name: string,
  make: () => Promise<DashboardDayStore>,
): void {
  describe(`DashboardDayStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenListed_ThenEmpty", async () => {
      const store = await make();
      expect(await store.list("ai", [D1, D2])).toEqual([]);
      expect(await store.list("ai", [])).toEqual([]);
    });

    it("GivenDaysOfTwoProjects_WhenListed_ThenOnlyTheAskedProjectsAskedDays", async () => {
      const store = await make();
      expect(await store.put(runDay("ai", D1, 2))).toBe(true);
      await store.put(runDay("ai", D2, 3));
      await store.put(runDay("medi", D1, 9));
      expect(await store.list("ai", [D1])).toEqual([runDay("ai", D1, 2)]);
      const both = await store.list("ai", [D1, D2]);
      expect(both.map((d) => d.cost.runs).sort()).toEqual([2, 3]);
    });

    it("GivenAStoredDay_WhenAPutWasReadAsLateOrLater_ThenItReplacesIt", async () => {
      const store = await make();
      await store.put(runDay("ai", D1, 2, 5));
      expect(await store.put(runDay("ai", D1, 1, 5))).toBe(true);
      expect(await store.put(runDay("ai", D1, 4, 6))).toBe(true);
      expect((await store.list("ai", [D1]))[0]?.cost.runs).toBe(4);
    });

    it("GivenAStoredDay_WhenAPutWasReadEarlier_ThenItIsDropped", async () => {
      const store = await make();
      await store.put(runDay("ai", D1, 4, 6));
      expect(await store.put(runDay("ai", D1, 9, 5))).toBe(false);
      expect((await store.list("ai", [D1]))[0]?.cost.runs).toBe(4);
    });

    it("GivenRacingPutsForOneDay_WhenAllSettle_ThenTheLatestReadIsStored", async () => {
      const store = await make();
      await Promise.all([3, 1, 5, 2, 4].map((n) => store.put(runDay("ai", D1, n, n))));
      expect((await store.list("ai", [D1]))[0]?.cost.runs).toBe(5);
    });

    it("GivenAStoredDay_WhenMarkedDirty_ThenItsDirtyAtIsSet", async () => {
      const store = await make();
      await store.put(runDay("ai", D1, 2, 5));
      await store.markDirty("ai", D1, "2026-12-02T00:07:00.000Z");
      expect((await store.list("ai", [D1]))[0]?.dirtyAt).toBe("2026-12-02T00:07:00.000Z");
    });

    it("GivenNoStoredDay_WhenMarkedDirty_ThenItStillReadsAsMissing", async () => {
      const store = await make();
      await store.markDirty("ai", D1, "2026-12-02T00:07:00.000Z");
      expect(await store.list("ai", [D1])).toEqual([]);
    });

    it("GivenAMarkBeforeTheFirstRecord_WhenARebuildReadEarlierIsPut_ThenTheDayIsDirty", async () => {
      const store = await make();
      await store.markDirty("ai", D1, "2026-12-02T00:07:00.000Z");
      expect(await store.put(runDay("ai", D1, 1, 5))).toBe(true);
      expect((await store.list("ai", [D1]))[0]?.dirtyAt).toBe("2026-12-02T00:07:00.000Z");
    });

    it("GivenAMarkBeforeTheFirstRecord_WhenARebuildReadLaterIsPut_ThenTheDayIsClean", async () => {
      const store = await make();
      await store.markDirty("ai", D1, "2026-12-02T00:07:00.000Z");
      expect(await store.put(runDay("ai", D1, 1, 8))).toBe(true);
      expect((await store.list("ai", [D1]))[0]?.dirtyAt).toBeNull();
    });

    it("GivenADayMarkedDirtyAfterARebuildsRead_WhenTheRebuildIsPut_ThenTheMarkIsKept", async () => {
      const store = await make();
      await store.put(runDay("ai", D1, 1, 0));
      await store.markDirty("ai", D1, "2026-12-02T00:06:00.000Z");
      expect(await store.put(runDay("ai", D1, 2, 5))).toBe(true);
      const [kept] = await store.list("ai", [D1]);
      expect(kept).toMatchObject({ cost: { runs: 2 }, dirtyAt: "2026-12-02T00:06:00.000Z" });

      expect(await store.put(runDay("ai", D1, 3, 7))).toBe(true);
      expect((await store.list("ai", [D1]))[0]?.dirtyAt).toBeNull();
    });

    it("GivenAnInvalidRecord_WhenPut_ThenRejectedAndNothingStored", async () => {
      const store = await make();
      await expect(store.put({ ...runDay("ai", D1, 1), reviewBlockers: -1 })).rejects.toThrow();
      expect(await store.list("ai", [D1])).toEqual([]);
    });
  });
}
