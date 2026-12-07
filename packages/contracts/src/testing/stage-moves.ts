import { describe, expect, it } from "vitest";
import type { StoredStageMoves } from "../entities/stage-moves";
import { MAX_STAGE_MOVE_BATCH, type StageMoveStore } from "../ports/stage-moves";

const record = (projectId: string, ticketId: string, moves = 1): StoredStageMoves => ({
  projectId,
  ticketId,
  ticketUpdatedAt: "2026-12-07T10:00:00.000Z",
  readAt: "2026-12-07T10:00:05.000Z",
  moves: Array.from({ length: moves }, (_, i) => ({
    id: `${ticketId}-e${i}`,
    from: i === 0 ? "backlog" : "ready",
    to: i === 0 ? "ready" : "in_progress",
    at: `2026-12-07T09:0${i}:00.000Z`,
  })),
});

/**
 * `make` must return an empty store. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function stageMoveStoreContract(name: string, make: () => Promise<StageMoveStore>): void {
  describe(`StageMoveStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenEmpty", async () => {
      const store = await make();
      expect(await store.get("ai", ["t1"])).toEqual([]);
      expect(await store.get("ai", [])).toEqual([]);
    });

    it("GivenRecordsOfTwoProjects_WhenRead_ThenOnlyTheAskedProjectsAskedTickets", async () => {
      const store = await make();
      await store.put([record("ai", "t1", 2), record("ai", "t2"), record("medi", "t1")]);
      expect(await store.get("ai", ["t1", "t3"])).toEqual([record("ai", "t1", 2)]);
      const both = await store.get("ai", ["t1", "t2"]);
      expect(both.map((r) => r.ticketId).sort()).toEqual(["t1", "t2"]);
    });

    it("GivenAStoredRecord_WhenPutAgain_ThenReplaced", async () => {
      const store = await make();
      await store.put([record("ai", "t1", 1)]);
      await store.put([record("ai", "t1", 2)]);
      expect((await store.get("ai", ["t1"]))[0]?.moves).toHaveLength(2);
    });

    it("GivenMoreThanTheBatch_WhenReadOrPut_ThenRejected", async () => {
      const store = await make();
      const ids = Array.from({ length: MAX_STAGE_MOVE_BATCH + 1 }, (_, i) => `t${i}`);
      await expect(store.get("ai", ids)).rejects.toThrow();
      await expect(store.put(ids.map((id) => record("ai", id, 0)))).rejects.toThrow();
    });

    it("GivenAnInvalidRecord_WhenPut_ThenRejectedAndNothingStored", async () => {
      const store = await make();
      await expect(store.put([{ ...record("ai", "t1"), readAt: "soon" }])).rejects.toThrow();
      expect(await store.get("ai", ["t1"])).toEqual([]);
    });
  });
}
