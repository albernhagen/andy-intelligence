import {
  InMemoryBaselineConfigStore,
  InMemoryConfigChangeStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BaselineConfigService, type BaselineCatalog } from "./baseline-config-service";
import { ConfigRevert } from "./config-revert";
import { ProjectService } from "./projects";

/** AI-586: the baseline settings screen's service: rows, owner-only writes, logged and revertable. */

const OWNER = "user:uid-1" as const;
const BY = { actor: OWNER, email: "andy@example.com" };

const CATALOG: BaselineCatalog = {
  manifest: {
    managed: [
      { path: ".github/workflows/ci.yml" },
      { path: ".github/workflows/secret-scan.yml" },
      { path: ".claude/settings.json" },
      { path: "eslint.preset.js" },
    ],
    lines: [{ path: ".gitignore" }],
  },
  rules: ["protect-main/deletion", "protect-main/required_linear_history"],
  catchUps: [{ id: "vitest-isolate-false", title: "Share one module graph" }],
  platformChecks: ["check", "e2e"],
};

async function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["albernhagen/medi"] });
  const store = new InMemoryBaselineConfigStore();
  const changes = new InMemoryConfigChangeStore();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 6, 12, 0, tick++));
  let id = 0;
  const service = new BaselineConfigService(
    tracker,
    store,
    CATALOG,
    changes,
    now,
    () => `c${++id}`,
  );
  const revert = new ConfigRevert(
    tracker,
    new ProjectService(tracker, null, null, now, changes),
    changes,
    now,
    null,
    null,
    service,
  );
  return { service, store, changes, revert };
}

describe("BaselineConfigService (AI-586)", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup();
  });

  it("GivenNoConfig_WhenRead_ThenEveryItemFollowsAndFloorItemsAreLocked", async () => {
    const view = await s.service.read("medi");
    expect(view.deviations).toBe(0);
    expect(view.items.map((i) => [i.id, i.group, i.floor])).toEqual([
      [".github/workflows/ci.yml", "workflow", false],
      [".github/workflows/secret-scan.yml", "workflow", true],
      [".claude/settings.json", "agent", false],
      ["eslint.preset.js", "file", false],
      [".gitignore", "lines", false],
      ["protect-main/deletion", "rule", true],
      ["protect-main/required_linear_history", "rule", false],
    ]);
    expect(view.items[0]?.checks).toEqual(["check"]);
    expect(view.catchUps).toEqual([
      expect.objectContaining({ id: "vitest-isolate-false", skipReason: null }),
    ]);
  });

  it("GivenAnItemSetOff_WhenRead_ThenItCountsAsADeviationAndIsLogged", async () => {
    const view = await s.service.setItem(
      "medi",
      { kind: "path", id: "eslint.preset.js", state: "off", reason: "Own lint config" },
      OWNER,
    );
    expect(view.deviations).toBe(1);
    expect(view.items.find((i) => i.id === "eslint.preset.js")).toMatchObject({
      state: "off",
      reason: "Own lint config",
    });
    const [logged] = await s.changes.listForProject("medi");
    expect(logged).toMatchObject({
      entity: "baseline",
      entityId: "medi",
      actor: "andy",
      diff: {
        "item:eslint.preset.js": {
          from: { state: "follow", reason: null, keptAtVersion: null },
          to: { state: "off", reason: "Own lint config", keptAtVersion: null },
        },
      },
    });
  });

  it("GivenTheSameStateAgain_WhenSet_ThenNothingMoreIsLogged", async () => {
    const off = { kind: "path", id: "eslint.preset.js", state: "off", reason: "x" } as const;
    await s.service.setItem("medi", off, OWNER);
    await s.service.setItem("medi", off, OWNER);
    expect(await s.changes.listForProject("medi")).toHaveLength(1);
  });

  it("GivenOffWithNoReason_WhenSet_ThenRefusedAndNothingStored", async () => {
    await expect(
      s.service.setItem("medi", { kind: "path", id: "eslint.preset.js", state: "off" }, OWNER),
    ).rejects.toMatchObject({ code: "invalid_field" });
    expect(await s.store.get("medi")).toBeNull();
  });

  it.each([
    ["path", ".github/workflows/secret-scan.yml"],
    ["rule", "protect-main/deletion"],
  ] as const)("GivenAFloor%s_WhenSetKeepLocal_ThenForbidden", async (kind, id) => {
    await expect(
      s.service.setItem("medi", { kind, id, state: "keep-local", reason: "mine" }, OWNER),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await s.changes.listForProject("medi")).toEqual([]);
  });

  it("GivenAnAgent_WhenItSetsAnItem_ThenForbidden", async () => {
    await expect(
      s.service.setItem(
        "medi",
        { kind: "rule", id: "protect-main/required_linear_history", state: "off", reason: "x" },
        "agent:run-1",
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    await expect(s.service.read("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("GivenACatchUpSkipped_WhenItsChangeIsReverted_ThenItIsNoLongerSkipped", async () => {
    const view = await s.service.setCatchUpSkip("medi", "vitest-isolate-false", "No vitest", OWNER);
    expect(view.catchUps[0]?.skipReason).toBe("No vitest");
    const [change] = await s.changes.listForProject("medi");
    await s.revert.revert("medi", change!.id, BY, "app");
    expect((await s.service.read("medi")).catchUps[0]?.skipReason).toBeNull();
    expect((await s.changes.get(change!.id))?.status).toBe("reverted");
  });

  it("GivenAKeepLocalChange_WhenReverted_ThenItFollowsAgainAndTheRevertIsLogged", async () => {
    await s.service.setItem(
      "medi",
      { kind: "path", id: ".claude/settings.json", state: "keep-local", reason: "Wider allow" },
      OWNER,
    );
    const [change] = await s.changes.listForProject("medi");
    await s.revert.revert("medi", change!.id, BY, "mcp");
    const view = await s.service.read("medi");
    expect(view.deviations).toBe(0);
    const log = await s.changes.listForProject("medi");
    expect(log).toHaveLength(2);
    expect(log[0]?.reason).toBe(`Revert of ${change!.id}`);
  });

  it("GivenProjectChecks_WhenSetThenReverted_ThenTheViewShowsThemTheChangeIsLoggedAndRevertRestoresTheList", async () => {
    await s.service.setRequiredChecks("medi", ["check-go"], OWNER);
    const view = await s.service.setRequiredChecks("medi", ["check-go", "lint-go"], OWNER);
    expect(view.requiredChecks).toEqual(["check-go", "lint-go"]);
    expect(view.platformChecks).toEqual(["check", "e2e"]);
    expect(view.deviations).toBe(0);
    const [latest] = await s.changes.listForProject("medi");
    expect(latest?.diff).toEqual({
      "checks:required": { from: ["check-go"], to: ["check-go", "lint-go"] },
    });
    await s.revert.revert("medi", latest!.id, BY, "app");
    expect((await s.service.read("medi")).requiredChecks).toEqual(["check-go"]);
  });

  it("GivenAPlatformCheckOrAnAgent_WhenSettingProjectChecks_ThenRefusedAndNothingStored", async () => {
    await expect(s.service.setRequiredChecks("medi", ["e2e"], OWNER)).rejects.toMatchObject({
      code: "invalid_field",
      message: expect.stringMatching(/^e2e is a platform required check/),
    });
    await expect(
      s.service.setRequiredChecks("medi", ["check-go"], "agent:run-1"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await s.store.get("medi")).toBeNull();
  });

  it("GivenTheItemChangedSince_WhenTheOlderChangeIsReverted_ThenNotRevertible", async () => {
    const id = "eslint.preset.js";
    await s.service.setItem("medi", { kind: "path", id, state: "off", reason: "a" }, OWNER);
    await s.service.setItem("medi", { kind: "path", id, state: "off", reason: "b" }, OWNER);
    const log = await s.changes.listForProject("medi");
    const older = log[log.length - 1]!;
    await expect(s.revert.revert("medi", older.id, BY, "app")).rejects.toMatchObject({
      code: "not_revertible",
    });
  });

  it("GivenARevertWhoseMarkFailed_WhenRevertedAgain_ThenItIsJustMarked", async () => {
    await s.service.setItem(
      "medi",
      { kind: "path", id: "eslint.preset.js", state: "off", reason: "a" },
      OWNER,
    );
    const [change] = await s.changes.listForProject("medi");
    const mark = vi.spyOn(s.changes, "markReverted").mockRejectedValueOnce(new Error("store down"));
    await expect(s.revert.revert("medi", change!.id, BY, "app")).rejects.toThrow("store down");
    expect((await s.service.read("medi")).deviations).toBe(0);
    await s.revert.revert("medi", change!.id, BY, "app");
    expect(mark).toHaveBeenCalledTimes(2);
    expect((await s.changes.get(change!.id))?.status).toBe("reverted");
    expect(await s.changes.listForProject("medi")).toHaveLength(2);
  });
});
