import {
  InMemoryConfigChangeStore,
  InMemoryModelCatalogStore,
  MODEL_CATALOG_MAX_MODELS,
  type ModelCatalog,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { chatModelFor, PROVISIONAL_PRICE_RESERVE_FACTOR, withClaudeApiPrices } from "./chat-route";
import { costRatesOf, estimateCostUsd } from "./cost";
import {
  aliasModel,
  catalogPrice,
  claudeVersion,
  confirmPrice,
  DEFAULT_MODEL_CATALOG,
  mergeCatalog,
  provisionalModels,
  refreshCatalog,
} from "./model-catalog";
import { MODEL_CATALOG_ENTITY, ModelCatalogService } from "./model-catalog-service";
import type { EffectiveRouting } from "./route-resolver";

const at = new Date("2026-12-07T06:00:00.000Z");
const listed = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

describe("claudeVersion", () => {
  it("GivenFamilyIds_ThenFamilyAndVersion", () => {
    expect(claudeVersion("claude-fable-5-2")).toEqual({ family: "fable", version: [5, 2] });
    expect(claudeVersion("claude-opus-6")).toEqual({ family: "opus", version: [6, 0] });
  });

  it("GivenDatedSnapshotsOrOtherIds_ThenNull", () => {
    for (const id of ["claude-haiku-4-5-20251001", "claude-mythos-5-2", "gpt-5", "opus"]) {
      expect(claudeVersion(id)).toBeNull();
    }
  });
});

describe("refreshCatalog", () => {
  it("GivenNothingNewer_ThenNoMoveAndCheckedAtStamped", () => {
    const { catalog, moves } = refreshCatalog(DEFAULT_MODEL_CATALOG, listed, at);
    expect(moves).toEqual([]);
    expect(catalog.aliases).toEqual(DEFAULT_MODEL_CATALOG.aliases);
    expect(catalog.checkedAt).toBe(at.toISOString());
  });

  it("GivenANewerFable_ThenAliasMovesWithTheOldPriceProvisional", () => {
    const { catalog, moves } = refreshCatalog(
      DEFAULT_MODEL_CATALOG,
      [...listed, "claude-fable-5-3"],
      at,
    );
    expect(moves).toEqual([
      { alias: "fable", from: "claude-fable-5-2", to: "claude-fable-5-3", provisional: true },
    ]);
    expect(catalog.aliases.fable).toBe("claude-fable-5-3");
    expect(catalog.models["claude-fable-5-3"]).toMatchObject({
      provisional: true,
      priceFrom: "claude-fable-5-2",
      eval: null,
      price: DEFAULT_MODEL_CATALOG.models["claude-fable-5-2"]!.price,
    });
    // The old model keeps its price: a route pinned to it still costs out.
    expect(catalog.models["claude-fable-5-2"]?.provisional).toBe(false);
    expect(provisionalModels(catalog).map((m) => m.id)).toEqual(["claude-fable-5-3"]);
  });

  it("GivenSeveralNewer_ThenTheNewestWins_AndMajorBeatsMinor", () => {
    const { catalog } = refreshCatalog(
      DEFAULT_MODEL_CATALOG,
      ["claude-opus-5-6", "claude-opus-6", "claude-opus-5-9", "claude-opus-4-8"],
      at,
    );
    expect(catalog.aliases.opus).toBe("claude-opus-6");
  });

  it("GivenOnlyOlderOrSnapshotIds_ThenNoMove", () => {
    const { moves } = refreshCatalog(
      DEFAULT_MODEL_CATALOG,
      ["claude-fable-5-1", "claude-sonnet-4-6", "claude-haiku-5-6-20270101"],
      at,
    );
    expect(moves).toEqual([]);
  });

  it("GivenTheNewerModelAlreadyPriced_ThenItsPriceIsKept", () => {
    const priced = confirmPrice(
      refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], at).catalog,
      "claude-fable-5-3",
      {
        inputUsdPerMTok: 6,
        outputUsdPerMTok: 30,
        cacheReadUsdPerMTok: 0.15,
        cacheWriteUsdPerMTok: 7.5,
      },
    )!;
    // Pretend an older catalog still points at 5.2 but already knows 5.3's price.
    const older: ModelCatalog = {
      ...priced,
      aliases: { ...priced.aliases, fable: "claude-fable-5-2" },
    };
    const { moves, catalog } = refreshCatalog(older, ["claude-fable-5-3"], at);
    expect(moves[0]?.provisional).toBe(false);
    expect(catalog.models["claude-fable-5-3"]?.price.inputUsdPerMTok).toBe(6);
  });

  it("GivenTooManyModels_ThenOldestUnnamedDropFirst", () => {
    let catalog = DEFAULT_MODEL_CATALOG;
    for (let i = 3; i < 3 + MODEL_CATALOG_MAX_MODELS; i += 1) {
      catalog = refreshCatalog(
        catalog,
        [`claude-fable-5-${i % 100}`],
        new Date(at.getTime() + i),
      ).catalog;
      if (i >= 99) break;
    }
    expect(Object.keys(catalog.models).length).toBeLessThanOrEqual(MODEL_CATALOG_MAX_MODELS);
    expect(catalog.models[catalog.aliases.fable!]).toBeDefined();
  });
});

describe("mergeCatalog", () => {
  it("GivenAStoredAliasOlderThanTheCode_ThenTheCodesWins", () => {
    const stored: ModelCatalog = {
      ...DEFAULT_MODEL_CATALOG,
      aliases: { ...DEFAULT_MODEL_CATALOG.aliases, fable: "claude-fable-5-1" },
    };
    expect(mergeCatalog(stored).aliases.fable).toBe("claude-fable-5-2");
  });

  it("GivenAStoredAliasNewer_ThenTheStoredWins", () => {
    const { catalog } = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], at);
    expect(mergeCatalog(catalog).aliases.fable).toBe("claude-fable-5-3");
  });
});

describe("catalog readers", () => {
  const moved = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], at).catalog;

  it("GivenAliases_ThenTheyResolveThroughTheCatalog", () => {
    expect(aliasModel(moved, "fable")).toBe("claude-fable-5-3");
    expect(aliasModel(moved, "opusplan")).toBe("claude-opus-5-5");
    expect(aliasModel(moved, "claude-fable-5-2")).toBeNull();
    expect(catalogPrice(moved, "nope")).toBeNull();
  });

  it("GivenARouteOnTheAlias_ThenChatFollows_AndAPinnedIdStays", () => {
    const routing = (model: string) =>
      ({
        tiers: { strong: [{ harness: "claude-code", provider: "claude-sub", model }] },
      }) as unknown as EffectiveRouting;
    expect(chatModelFor("strong", routing("fable"), moved)).toBe("claude-fable-5-3");
    expect(chatModelFor("strong", routing("claude-fable-5-2"), moved)).toBe("claude-fable-5-2");
  });

  it("GivenAProvisionalPrice_ThenTheSpendGateReservesAtTheSafetyFactor_UntilConfirmed", async () => {
    const prices = withClaudeApiPrices(
      async () => null,
      async () => moved,
    );
    const route = { harness: "direct", provider: "claude-api", model: "fable" } as const;
    expect(await prices(route)).toMatchObject({
      priceInPerMTokUsd: 8 * PROVISIONAL_PRICE_RESERVE_FACTOR,
      priceOutPerMTokUsd: 40 * PROVISIONAL_PRICE_RESERVE_FACTOR,
    });
    const confirmed = confirmPrice(
      moved,
      "claude-fable-5-3",
      moved.models["claude-fable-5-3"]!.price,
    )!;
    const after = withClaudeApiPrices(
      async () => null,
      async () => confirmed,
    );
    expect(await after(route)).toMatchObject({ priceInPerMTokUsd: 8 });
  });

  it("GivenTheCatalog_ThenSpendPricesAndCostRatesFollowIt", async () => {
    const prices = withClaudeApiPrices(
      async () => null,
      async () => moved,
    );
    expect(
      await prices({ harness: "direct", provider: "claude-api", model: "claude-fable-5-3" }),
    ).toMatchObject({
      priceInPerMTokUsd: 8 * PROVISIONAL_PRICE_RESERVE_FACTOR,
      priceOutPerMTokUsd: 40 * PROVISIONAL_PRICE_RESERVE_FACTOR,
    });
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    expect(estimateCostUsd("fable", usage as never, costRatesOf(moved))).toBe(8);
    expect(estimateCostUsd("claude-fable-5-3", usage as never)).toBeNull();
  });
});

describe("ModelCatalogService", () => {
  const owner = "user:andy" as const;
  const make = () => {
    const store = new InMemoryModelCatalogStore(() => at);
    const log = new InMemoryConfigChangeStore();
    return { store, log, svc: new ModelCatalogService(store, log, () => at) };
  };

  it("GivenNoStore_ThenTheCodesCatalogReadOnly", async () => {
    const svc = new ModelCatalogService(null, null);
    expect((await svc.read()).source).toBe("default");
    await expect(svc.refresh(listed)).rejects.toThrow();
  });

  it("GivenAnUnreadableStore_ThenTheCodesCatalog", async () => {
    const svc = new ModelCatalogService(
      {
        get: async () => Promise.reject(new Error("down")),
        put: async () => Promise.reject(new Error("down")),
      },
      null,
    );
    expect((await svc.read()).catalog).toBe(DEFAULT_MODEL_CATALOG);
  });

  it("GivenANewVersion_WhenRefreshed_ThenStoredAndLogged_ThenAndyConfirmsThePrice", async () => {
    const { svc, log } = make();
    const moves = await svc.refresh([...listed, "claude-fable-5-3"]);
    expect(moves).toHaveLength(1);
    const read = await svc.read();
    expect(read.catalog.aliases.fable).toBe("claude-fable-5-3");
    const [change] = await log.listGlobal(MODEL_CATALOG_ENTITY);
    expect(change).toMatchObject({
      actor: "scout",
      diff: { fable: { from: "claude-fable-5-2", to: "claude-fable-5-3" } },
    });
    expect(change?.reason).toContain("until you confirm it");

    const price = {
      inputUsdPerMTok: 6,
      outputUsdPerMTok: 30,
      cacheReadUsdPerMTok: 0.15,
      cacheWriteUsdPerMTok: 7.5,
    };
    const after = await svc.confirmPrice("claude-fable-5-3", price, read.updatedAt, owner);
    expect(after.catalog.models["claude-fable-5-3"]).toMatchObject({ price, provisional: false });
    expect(provisionalModels(after.catalog)).toEqual([]);
    expect(await svc.changeLog()).toHaveLength(2);
  });

  it("GivenAMovedVersion_WhenItsEvalIsNoted_ThenOnlyThatModelCarriesIt_EvenAfterAConflictingSave", async () => {
    const { svc, store } = make();
    await svc.refresh([...listed, "claude-fable-5-3"]);
    const put = store.put.bind(store);
    let first = true;
    store.put = async (...args) => {
      if (first) {
        first = false;
        const { updatedAt, ...stored } = (await store.get())!;
        await put(stored, updatedAt); // another save lands between read and write
      }
      return put(...args);
    };
    await svc.noteEval(["claude-fable-5-3", "claude-nope-1"], { runId: "r1", note: null });
    const { catalog } = await svc.read();
    expect(catalog.models["claude-fable-5-3"]?.eval).toEqual({ runId: "r1", note: null });
    expect(catalog.models["claude-fable-5-2"]?.eval).toBeNull();
    expect(catalog.models["claude-nope-1"]).toBeUndefined();
  });

  it("GivenAStaleStampOrUnknownModel_WhenConfirming_ThenRefused", async () => {
    const { svc } = make();
    await svc.refresh(["claude-fable-5-3"]);
    const price = DEFAULT_MODEL_CATALOG.models["claude-opus-5-5"]!.price;
    await expect(svc.confirmPrice("claude-fable-5-3", price, null, owner)).rejects.toMatchObject({
      code: "conflict",
    });
    const { updatedAt } = await svc.read();
    await expect(svc.confirmPrice("claude-nope-1", price, updatedAt, owner)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      svc.confirmPrice("claude-fable-5-3", price, updatedAt, "agent:run1"),
    ).rejects.toThrow();
  });

  it("GivenAStoreThatFailsAfterAGoodRead_ThenTheLastReadIsKept_AndRefreshThrowsWithoutWriting", async () => {
    const { svc, store } = make();
    await svc.refresh(["claude-fable-5-3"]);
    const good = await svc.read();
    const saved = await store.get();
    store.get = async () => Promise.reject(new Error("unavailable"));
    let puts = 0;
    const put = store.put.bind(store);
    store.put = async (...args) => {
      puts += 1;
      return put(...args);
    };
    expect((await svc.read()).catalog.aliases.fable).toBe("claude-fable-5-3");
    expect((await svc.read()).updatedAt).toBe(good.updatedAt);
    await expect(svc.refresh(["claude-fable-5-4"])).rejects.toThrow("unavailable");
    expect(puts).toBe(0);
    store.get = async () => saved;
    expect((await svc.read()).catalog.aliases.fable).toBe("claude-fable-5-3");
  });

  it("GivenARead_ThenCatalogIsReusedForAMinute", async () => {
    const { svc, store } = make();
    await svc.refresh(["claude-fable-5-3"]);
    await svc.read();
    let reads = 0;
    const get = store.get.bind(store);
    store.get = async () => {
      reads += 1;
      return get();
    };
    await svc.catalog();
    await svc.catalog();
    expect(reads).toBe(0);
  });
});
