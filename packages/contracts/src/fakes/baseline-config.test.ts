import { describe, expect, it } from "vitest";
import { BaselineConfig, BaselineItemSetting } from "../entities/baseline-config";
import { InMemoryBaselineConfigStore } from "./baseline-config";
import { WorkTrackerError } from "../ports";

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
  requiredChecks: [],
  updatedAt: meta.updatedAt,
};

describe("InMemoryBaselineConfigStore", () => {
  it("Given no config_When get_Then null", async () => {
    expect(await new InMemoryBaselineConfigStore().get("medi")).toBeNull();
  });

  it("Given a stored config_When put again_Then the new one replaces it", async () => {
    const store = new InMemoryBaselineConfigStore();
    await store.put(config, null);
    const later = { ...config, items: {}, updatedAt: "2026-12-06T06:00:00.000Z" };
    await store.put(later, config.updatedAt);
    expect(await store.get("medi")).toEqual(later);
  });

  it("Given a returned config_When the caller changes it_Then the stored one is untouched", async () => {
    const store = new InMemoryBaselineConfigStore();
    const got = await store.put(config, null);
    got.items = {};
    expect((await store.get("medi"))?.items).toEqual(config.items);
  });

  it("Given an off item without a reason_When put_Then it is refused", async () => {
    const bad = {
      ...config,
      items: { "x.yml": { state: "off", reason: null, keptAtVersion: null, ...meta } },
    } as unknown as BaselineConfig;
    await expect(new InMemoryBaselineConfigStore().put(bad, null)).rejects.toThrow(/reason/);
  });
});

describe("InMemoryBaselineConfigStore conflicts", () => {
  it("Given two edits from the same read_When both put_Then the second is a conflict", async () => {
    const store = new InMemoryBaselineConfigStore();
    await store.put(config, null);
    await store.put({ ...config, updatedAt: "2026-12-06T06:00:00.000Z" }, config.updatedAt);
    const second = store.put(
      { ...config, updatedAt: "2026-12-06T06:01:00.000Z" },
      config.updatedAt,
    );
    await expect(second).rejects.toBeInstanceOf(WorkTrackerError);
  });

  it("Given a stored config_When put expects none_Then it is a conflict", async () => {
    const store = new InMemoryBaselineConfigStore();
    await store.put(config, null);
    await expect(store.put(config, null)).rejects.toThrow(/changed/);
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
