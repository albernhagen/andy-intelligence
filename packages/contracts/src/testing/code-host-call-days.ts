import { describe, expect, it } from "vitest";
import type { CodeHostCallDayStore } from "../ports/code-host-call-days";

const D1 = "2026-12-01T00:00:00.000Z";
const D2 = "2026-12-02T00:00:00.000Z";

/**
 * `make` must return an empty store. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function codeHostCallDayStoreContract(
  name: string,
  make: () => Promise<CodeHostCallDayStore>,
): void {
  describe(`CodeHostCallDayStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenListed_ThenEmpty", async () => {
      const store = await make();
      expect(await store.list("ai", [D1, D2])).toEqual([]);
      expect(await store.list(null, [])).toEqual([]);
    });

    it("GivenAddsForOneDay_WhenListed_ThenTheyAreSummed", async () => {
      const store = await make();
      await store.add([{ projectId: "ai", day: D1, calls: 3 }]);
      await store.add([{ projectId: "ai", day: D1, calls: 4 }]);
      expect(await store.list("ai", [D1])).toEqual([{ projectId: "ai", day: D1, calls: 7 }]);
    });

    it("GivenConcurrentAdds_WhenAllSettle_ThenEveryCallCounts", async () => {
      const store = await make();
      await Promise.all(
        [1, 2, 3, 4].map((n) => store.add([{ projectId: "ai", day: D1, calls: n }])),
      );
      expect((await store.list("ai", [D1]))[0]?.calls).toBe(10);
    });

    it("GivenProjectsAndThePlatform_WhenListed_ThenOnlyTheAskedOnesAskedDays", async () => {
      const store = await make();
      await store.add([
        { projectId: "ai", day: D1, calls: 1 },
        { projectId: "ai", day: D2, calls: 2 },
        { projectId: "medi", day: D1, calls: 5 },
        { projectId: null, day: D1, calls: 9 },
      ]);
      const ai = await store.list("ai", [D1, D2]);
      expect(ai.map((d) => d.calls).sort()).toEqual([1, 2]);
      expect(await store.list(null, [D1, D2])).toEqual([{ projectId: null, day: D1, calls: 9 }]);
      expect(await store.list("medi", [D2])).toEqual([]);
    });

    it("GivenAnInvalidEntry_WhenAdded_ThenRejectedAndNothingStored", async () => {
      const store = await make();
      await expect(store.add([{ projectId: "ai", day: D1, calls: -1 }])).rejects.toThrow();
      expect(await store.list("ai", [D1])).toEqual([]);
    });
  });
}
