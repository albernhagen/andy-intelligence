import { DEFAULT_MODEL_CATALOG, refreshCatalog } from "@andy/domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthEnv } from "./auth";
import {
  CURRENT_MODELS_PATH,
  CURRENT_MODELS_RATE_LIMIT,
  registerCurrentModels,
} from "./current-models";

const NOW = new Date("2026-12-30T18:00:00Z");

function setup() {
  const app = new Hono<AuthEnv>();
  const { catalog } = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-sonnet-9"], NOW);
  registerCurrentModels(app, { catalog: async () => catalog, now: () => NOW });
  return () => app.request(CURRENT_MODELS_PATH);
}

describe("current models endpoint (AI-1420)", () => {
  it("GivenTheCatalogMoved_WhenAnyoneReads_ThenOnlyTheFamiliesNewestIds", async () => {
    const res = await setup()();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      models: { ...DEFAULT_MODEL_CATALOG.aliases, sonnet: "claude-sonnet-9" },
    });
  });

  it("GivenTooManyReadsInAMinute_WhenRead_Then429", async () => {
    const read = setup();
    for (let i = 0; i < CURRENT_MODELS_RATE_LIMIT; i++) await read();
    expect((await read()).status).toBe(429);
  });
});
