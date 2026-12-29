import {
  InMemoryConfigChangeStore,
  InMemoryModelCatalogStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { DEFAULT_MODEL_CATALOG, ModelCatalogService, refreshCatalog } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { anthropicModelLister, evalOnAliasMoves, refreshModelCatalog } from "./model-refresh";
import { ownerOnlyAccess } from "./project-access";

/** AI-477: the model catalog over REST and MCP, and the weekly refresh's Anthropic adapter. */

const PUBLIC_URL = "http://localhost";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token === "andy") return { uid: "uid-1", email: "andy@example.com", emailVerified: true };
    throw new Error("bad token");
  },
};
const newPrice = {
  inputUsdPerMTok: 6,
  outputUsdPerMTok: 30,
  cacheReadUsdPerMTok: 0.15,
  cacheWriteUsdPerMTok: 7.5,
};

async function setup() {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "AI", key: "AI" });
  const grants = new InMemoryOAuthGrantStore();
  const modelCatalogStore = new InMemoryModelCatalogStore();
  // A refresh already moved fable to 5.3, its price copied from 5.2.
  const moved = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], new Date());
  await modelCatalogStore.put(moved.catalog, null);
  const app = createApp({
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    configChanges: new InMemoryConfigChangeStore(),
    projectAccess: ownerOnlyAccess(),
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    modelCatalogStore,
  });
  const call = async (method: string, path: string, body?: unknown, token = "andy") => {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  return { call, mcp: () => mcpCaller(app, grants, `${PUBLIC_URL}/mcp`) };
}

describe("model catalog routes (AI-477)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAMovedAlias_WhenRead_ThenItAndTheCopiedPriceShow", async () => {
    const { call } = await setup();
    const res = await call("GET", "/api/models/catalog");
    expect(res.status).toBe(200);
    expect(res.json.catalog.aliases.fable).toBe("claude-fable-5-3");
    expect(res.json.catalog.models["claude-fable-5-3"]).toMatchObject({
      priceFrom: "claude-fable-5-2",
      eval: null,
    });
    expect(res.json.catalog.models["claude-fable-5-3"]).not.toHaveProperty("provisional");
  });

  it("GivenThePriceCorrected_ThenStoredLoggedAndAStaleSaveRefused", async () => {
    const { call } = await setup();
    const { updatedAt } = (await call("GET", "/api/models/catalog")).json;
    const saved = await call("PUT", "/api/models/catalog/claude-fable-5-3/price", {
      price: newPrice,
      ifUpdatedAt: updatedAt,
    });
    expect(saved.status).toBe(200);
    expect(saved.json.catalog.models["claude-fable-5-3"]).toMatchObject({
      price: newPrice,
      priceFrom: null,
    });
    const stale = await call("PUT", "/api/models/catalog/claude-fable-5-3/price", {
      price: newPrice,
      ifUpdatedAt: updatedAt,
    });
    expect(stale.status).toBe(409);
    const changes = (await call("GET", "/api/models/catalog/changes")).json;
    expect(changes[0]).toMatchObject({ entity: "model-catalog", status: "applied" });
  });

  it("GivenAnUnknownModel_WhenCorrected_Then404", async () => {
    const { call } = await setup();
    const { updatedAt } = (await call("GET", "/api/models/catalog")).json;
    const res = await call("PUT", "/api/models/catalog/claude-nope-9/price", {
      price: newPrice,
      ifUpdatedAt: updatedAt,
    });
    expect(res.status).toBe(404);
  });

  it("GivenMcp_WhenReadAndCorrected_ThenTheSameAsTheWeb", async () => {
    const { mcp } = await setup();
    const caller = await mcp();
    const { data } = await caller("get_model_catalog");
    expect(data).not.toHaveProperty("toConfirm");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    const fable = (data.models as any[]).find((m) => m.id === "claude-fable-5-3");
    expect(fable).toMatchObject({ priceFrom: "claude-fable-5-2", aliases: ["fable"], eval: null });
    const confirmed = await caller("confirm_model_price", {
      model: "claude-fable-5-3",
      ...newPrice,
      ifUpdatedAt: data.updatedAt,
    });
    expect(confirmed.isError).toBe(false);
    const after = (await caller("get_model_catalog")).data;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    expect((after.models as any[]).find((m) => m.id === "claude-fable-5-3")).toMatchObject({
      priceFrom: null,
      price: newPrice,
    });
  });
});

describe("weekly model refresh (AI-477)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const lister = (ids: string[] | Error, key: string | null = "sk-test") =>
    anthropicModelLister({
      readKey: async () => key,
      client: () =>
        ({
          models: {
            list: () => {
              if (ids instanceof Error) throw ids;
              return (async function* () {
                for (const id of ids) yield { id };
              })();
            },
          },
        }) as never,
    });

  it("GivenANewerFable_WhenRefreshed_ThenTheAliasMovesAndIsLogged", async () => {
    const store = new InMemoryModelCatalogStore();
    const changes = new InMemoryConfigChangeStore();
    const svc = new ModelCatalogService(store, changes);
    const [result] = await refreshModelCatalog(svc, [
      lister(["claude-opus-5-5", "claude-fable-5-3", "claude-haiku-4-5-20251001"]),
    ]);
    expect(result).toMatchObject({
      provider: "anthropic",
      outcome: "refreshed",
      listed: 3,
      moves: [{ alias: "fable", to: "claude-fable-5-3", priceCopied: true }],
    });
    expect((await store.get())?.aliases.fable).toBe("claude-fable-5-3");
  });

  it("GivenNoKeyOrAFailedList_ThenSkippedAndNothingChanges", async () => {
    const store = new InMemoryModelCatalogStore();
    const svc = new ModelCatalogService(store, null);
    const results = await refreshModelCatalog(svc, [
      lister([], null),
      lister(Object.assign(new Error("nope"), { status: 401 })),
    ]);
    expect(results).toEqual([
      { provider: "anthropic", outcome: "skipped", reason: "no Claude API key is set" },
      { provider: "anthropic", outcome: "skipped", reason: "the models list answered 401" },
    ]);
    expect(await store.get()).toBeNull();
  });

  it("GivenAnUnsavableCatalog_ThenSkippedNotThrown", async () => {
    const svc = new ModelCatalogService(null, null);
    const [result] = await refreshModelCatalog(svc, [lister(["claude-fable-5-3"])]);
    expect(result).toMatchObject({ outcome: "skipped", reason: "the catalog could not be saved" });
  });

  it("GivenAMove_WhenRefreshed_ThenOnMovesRunsOnceWithEveryMove_AndNotWhenNothingMoved", async () => {
    const svc = new ModelCatalogService(new InMemoryModelCatalogStore(), null);
    const onMoves = vi.fn(async () => {});
    await refreshModelCatalog(
      svc,
      [lister(["claude-fable-5-3"]), lister(["claude-fable-5-3"])],
      onMoves,
    );
    expect(onMoves).toHaveBeenCalledTimes(1);
    expect(onMoves).toHaveBeenCalledWith([
      expect.objectContaining({ alias: "fable", to: "claude-fable-5-3" }),
    ]);
    await refreshModelCatalog(svc, [lister(["claude-fable-5-3"])], onMoves);
    expect(onMoves).toHaveBeenCalledTimes(1);
  });

  it("GivenAMove_WhenItsEvalStarts_ThenTheRunIsNotedOnTheNewVersion_AndAFailureNeverThrows", async () => {
    const store = new InMemoryModelCatalogStore();
    const svc = new ModelCatalogService(store, null);
    const moves = await svc.refresh(["claude-fable-5-3"]);
    const start = vi.fn(async () => ({ runId: "r1", note: null }));
    await evalOnAliasMoves({ startOnAliasMoves: start }, svc, moves);
    expect(start).toHaveBeenCalledWith(moves);
    expect((await store.get())?.models["claude-fable-5-3"]?.eval).toEqual({
      runId: "r1",
      note: null,
    });

    const broken = { startOnAliasMoves: async () => Promise.reject(new Error("down")) };
    await expect(evalOnAliasMoves(broken, svc, moves)).resolves.toBeUndefined();
    await evalOnAliasMoves({ startOnAliasMoves: start }, svc, []);
    expect(start).toHaveBeenCalledTimes(1);

    const lostNote = vi.spyOn(console, "log");
    const unsavable = { noteEval: async () => Promise.reject(new Error("conflict")) };
    await expect(
      evalOnAliasMoves({ startOnAliasMoves: start }, unsavable, moves),
    ).resolves.toBeUndefined();
    expect(lostNote.mock.calls.flat().join(" ")).toMatch(/couldn't note.*r1/);
  });
});
