import { describe, expect, it } from "vitest";
import { BaselineConfig, BaselineItemSetting } from "../entities/baseline-config";
import { InMemoryBaselineConfigStore } from "./baseline-config";

const meta = { updatedAt: "2026-12-06T05:00:00.000Z", updatedBy: "user:andy" };
const config: BaselineConfig = {
  projectId: "medi",
  items: {
    ".github/workflows/e2e.yml": {
      state: "off",
      reason: "No UI yet",
      keptAtVersion: null,
      ...meta,
    },
  },
  rules: {},
  catchUpSkips: { "ai-520": { reason: "Not used", ...meta } },
  autoUpdatePausedUntil: null,
  updatedAt: meta.updatedAt,
};

describe("InMemoryBaselineConfigStore", () => {
  it("Given no config_When get_Then null", async () => {
    expect(await new InMemoryBaselineConfigStore().get("medi")).toBeNull();
  });

  it("Given a stored config_When put again_Then the new one replaces it", async () => {
    const store = new InMemoryBaselineConfigStore();
    await store.put(config);
    await store.put({ ...config, items: {} });
    expect(await store.get("medi")).toEqual({ ...config, items: {} });
  });

  it("Given a returned config_When the caller changes it_Then the stored one is untouched", async () => {
    const store = new InMemoryBaselineConfigStore();
    const got = await store.put(config);
    got.items = {};
    expect((await store.get("medi"))?.items).toEqual(config.items);
  });

  it("Given an off item without a reason_When put_Then it is refused", async () => {
    const bad = {
      ...config,
      items: { "x.yml": { state: "off", reason: null, keptAtVersion: null, ...meta } },
    } as unknown as BaselineConfig;
    await expect(new InMemoryBaselineConfigStore().put(bad)).rejects.toThrow(/reason/);
  });
});

describe("BaselineItemSetting", () => {
  it("Given follow without a reason_When parsed_Then it is accepted", () => {
    expect(BaselineItemSetting.safeParse({ state: "follow", reason: null, ...meta }).success).toBe(
      true,
    );
  });

  it("Given a blank reason_When parsed_Then it is refused", () => {
    const r = BaselineItemSetting.safeParse({ state: "keep-local", reason: "   ", ...meta });
    expect(r.success).toBe(false);
  });

  it("Given keptAtVersion on an off item_When parsed_Then it is refused", () => {
    const r = BaselineItemSetting.safeParse({
      state: "off",
      reason: "No UI",
      keptAtVersion: "abc1234",
      ...meta,
    });
    expect(r.success).toBe(false);
  });

  it("Given a path that climbs out of the repo_When parsed in a config_Then it is refused", () => {
    const r = BaselineConfig.safeParse({
      ...config,
      items: { "../x": config.items[".github/workflows/e2e.yml"] },
    });
    expect(r.success).toBe(false);
  });
});
