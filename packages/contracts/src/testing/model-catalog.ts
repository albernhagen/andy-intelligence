import { describe, expect, it } from "vitest";
import type { ModelCatalog } from "../entities/model-catalog";
import type { ModelCatalogStore } from "../ports/model-catalog";

const price = {
  inputUsdPerMTok: 8,
  outputUsdPerMTok: 40,
  cacheReadUsdPerMTok: 0.2,
  cacheWriteUsdPerMTok: 10,
};

function catalog(fable: string): ModelCatalog {
  return {
    aliases: { fable },
    models: {
      [fable]: {
        id: fable,
        provider: "anthropic",
        price,
        provisional: false,
        priceFrom: null,
        eval: null,
        addedAt: "2026-12-01T00:00:00.000Z",
      },
    },
    checkedAt: null,
  };
}

/**
 * `make` must return an empty store whose clock is `now`.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function modelCatalogStoreContract(
  name: string,
  make: (now: () => Date) => Promise<ModelCatalogStore>,
): void {
  describe(`ModelCatalogStore contract: ${name}`, () => {
    let clock = new Date("2026-12-02T10:00:00.000Z");
    const fresh = () => {
      clock = new Date("2026-12-02T10:00:00.000Z");
      return make(() => clock);
    };
    const isConflict = (err: unknown) => (err as { code?: string }).code === "conflict";

    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await fresh()).get()).toBeNull();
    });

    it("GivenNothingStored_WhenPutWithNull_ThenStoredAndStamped", async () => {
      const store = await fresh();
      const saved = await store.put(catalog("claude-fable-5-2"), null);
      expect(saved).toEqual({ ...catalog("claude-fable-5-2"), updatedAt: clock.toISOString() });
      expect(await store.get()).toEqual(saved);
    });

    it("GivenStored_WhenPutWithTheStampRead_ThenReplacedWithALaterStamp", async () => {
      const store = await fresh();
      const first = await store.put(catalog("claude-fable-5-2"), null);
      const second = await store.put(catalog("claude-fable-5-3"), first.updatedAt);
      expect(second.aliases.fable).toBe("claude-fable-5-3");
      expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
      expect(await store.get()).toEqual(second);
    });

    it("GivenStored_WhenPutWithAStaleOrNullStamp_ThenConflictAndNothingWritten", async () => {
      const store = await fresh();
      const first = await store.put(catalog("claude-fable-5-2"), null);
      const second = await store.put(catalog("claude-fable-5-3"), first.updatedAt);
      for (const stale of [first.updatedAt, null]) {
        await expect(store.put(catalog("claude-fable-6"), stale)).rejects.toSatisfy(isConflict);
      }
      expect(await store.get()).toEqual(second);
    });

    it("GivenABadId_WhenPut_ThenRejectedAndNothingWritten", async () => {
      const store = await fresh();
      await expect(store.put(catalog("Not An Id"), null)).rejects.toThrow();
      expect(await store.get()).toBeNull();
    });
  });
}
