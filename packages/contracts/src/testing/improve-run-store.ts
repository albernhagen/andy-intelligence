import { describe, expect, it } from "vitest";
import { ImproveRun } from "../entities/improve-run";
import type { ImproveRunStore } from "../ports/improve-runs";

export function improveRunFixture(over: Partial<ImproveRun> = {}): ImproveRun {
  return ImproveRun.parse({
    projectId: "ai",
    week: "2026-12-21",
    inputs: [],
    problems: [],
    createdAt: "2026-12-21T00:00:00.000Z",
    ...over,
  });
}

/** What every ImproveRunStore must do (AI-1117): the fake and the Firestore adapter run it. */
export function improveRunStoreContract(name: string, make: () => Promise<ImproveRunStore>) {
  describe(`ImproveRunStore contract: ${name}`, () => {
    it("GivenAWeekWithARecord_WhenCreatedAgain_ThenNothingIsWritten", async () => {
      const store = await make();
      expect(await store.create(improveRunFixture({ outcome: "started" }))).toBe(true);
      expect(await store.create(improveRunFixture({ outcome: "skipped", reason: "x" }))).toBe(
        false,
      );
      expect((await store.get("ai", "2026-12-21"))?.outcome).toBe("started");
    });

    it("GivenAStoredRecord_WhenPut_ThenItIsReplacedAndOtherProjectsAndWeeksAreApart", async () => {
      const store = await make();
      await store.create(improveRunFixture({ outcome: "started" }));
      await store.put(improveRunFixture({ outcome: "recorded", runId: "r1" }));
      expect(await store.get("ai", "2026-12-21")).toMatchObject({
        outcome: "recorded",
        runId: "r1",
      });
      expect(await store.get("other", "2026-12-21")).toBeNull();
      expect(await store.get("ai", "2026-12-14")).toBeNull();
    });

    it("GivenSeveralWeeks_WhenListed_ThenNewestFirstCappedAndOnlyThatProject", async () => {
      const store = await make();
      for (const week of ["2026-12-07", "2026-12-21", "2026-12-14"])
        await store.put(improveRunFixture({ week }));
      await store.put(improveRunFixture({ projectId: "other", week: "2026-12-28" }));
      expect((await store.list("ai", 2)).map((r) => r.week)).toEqual(["2026-12-21", "2026-12-14"]);
      expect(await store.list("ai", 0)).toEqual([]);
      expect((await store.list("other", 5)).map((r) => r.projectId)).toEqual(["other"]);
    });
  });
}
