import { describe, expect, it } from "vitest";
import type { FileLeaseState } from "../entities/file-leases";
import type { FileLeaseStore } from "../ports/file-leases";

/**
 * `make` must return an empty store. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function fileLeaseStoreContract(name: string, make: () => Promise<FileLeaseStore>): void {
  describe(`FileLeaseStore contract: ${name}`, () => {
    const state = (projectId: string, keys: string[], version: number): FileLeaseState => ({
      projectId,
      leases: keys.map((key, i) => ({
        ticketId: `t${i}`,
        ticketKey: key,
        paths: [`apps/${key.toLowerCase()}`],
        takenAt: "2026-12-13T10:00:00.000Z",
      })),
      version,
    });
    const isConflict = (err: unknown) => (err as { code?: string }).code === "conflict";

    it("GivenNothingStored_WhenRead_ThenTheEmptyRecordAtVersion0", async () => {
      expect(await (await make()).get("ai")).toEqual({ projectId: "ai", leases: [], version: 0 });
    });

    it("GivenAPut_WhenRead_ThenTheLeasesAtTheNextVersion", async () => {
      const store = await make();
      const stored = await store.put(state("ai", ["AI-1"], 0), 0);
      expect(stored.version).toBe(1);
      expect(await store.get("ai")).toEqual(stored);
      expect((await store.get("other")).leases).toEqual([]);
    });

    it("GivenAStaleVersion_WhenPut_ThenConflictAndNothingWritten", async () => {
      const store = await make();
      await store.put(state("ai", ["AI-1"], 0), 0);
      await expect(store.put(state("ai", ["AI-2"], 0), 0)).rejects.toSatisfy(isConflict);
      expect((await store.get("ai")).leases.map((l) => l.ticketKey)).toEqual(["AI-1"]);
    });

    it("GivenTwoConcurrentPutsFromOneRead_WhenRun_ThenExactlyOneWins", async () => {
      const store = await make();
      const results = await Promise.allSettled([
        store.put(state("ai", ["AI-1"], 0), 0),
        store.put(state("ai", ["AI-2"], 0), 0),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await store.get("ai")).version).toBe(1);
    });
  });
}
