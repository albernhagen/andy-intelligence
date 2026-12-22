import {
  InMemoryBaselineConfigStore,
  InMemoryConfigChangeStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type BaselineConfigView,
} from "@andy/contracts";
import { BASELINE_SECURITY_FLOOR } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { BUNDLED_BASELINE_CATALOG } from "./baseline-config";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-586: Project settings → Baseline's config table (`/api/projects/{id}/baseline-config`) and MCP
 * `get_baseline_config`, `set_setting` (`baselineItem`, `catchUpSkip`): one service, the same rules,
 * every change in Settings changes with revert. Only the allow-listed owner writes.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token === "andy") return { uid: "andy", email: "andy@example.com", emailVerified: true };
    if (token === "eve") return { uid: "eve", email: "eve@example.com", emailVerified: true };
    throw new Error("bad token");
  },
};
const auth = (token = "andy") => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const tracker = new InMemoryWorkTracker();
  const grants = new InMemoryOAuthGrantStore();
  const configChanges = new InMemoryConfigChangeStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    configChanges,
    baselineConfigs: new InMemoryBaselineConfigStore(),
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["albernhagen/medi"] });
  return { app, grants, configChanges };
}

type App = Awaited<ReturnType<typeof setup>>["app"];
const put = (app: App, path: string, body: object, token?: string) =>
  app.request(`/api/projects/medi/baseline-config/${path}`, {
    method: "PUT",
    headers: auth(token),
    body: JSON.stringify(body),
  });

describe("baseline config (AI-586)", () => {
  it("GivenTheBundledBaseline_WhenRead_ThenEveryManifestPathAndRuleIsListedWithTheFloorLocked", async () => {
    const { app } = await setup();
    const res = await app.request("/api/projects/medi/baseline-config", { headers: auth() });
    expect(res.status).toBe(200);
    const view = (await res.json()) as BaselineConfigView;
    const ids = view.items.map((i) => i.id);
    expect(ids).toContain(".github/workflows/ci.yml");
    expect(ids).toContain("protect-main/deletion");
    expect(view.items.length).toBe(
      BUNDLED_BASELINE_CATALOG.rules.length +
        new Set([
          ...BUNDLED_BASELINE_CATALOG.manifest.managed.map((m) => m.path),
          ...(BUNDLED_BASELINE_CATALOG.manifest.lines ?? []).map((m) => m.path),
        ]).size,
    );
    const floor = view.items.filter((i) => i.floor).map((i) => i.id);
    expect(floor.sort()).toEqual(
      [...BASELINE_SECURITY_FLOOR.paths, ...BASELINE_SECURITY_FLOOR.rules].sort(),
    );
  });

  it("GivenAnItemSetOffOnTheWeb_WhenMcpReadsIt_ThenTheSameAndTheChangeRevertsFromSettingsChanges", async () => {
    const { app, grants } = await setup();
    const res = await put(app, "items", {
      kind: "path",
      id: "eslint.preset.js",
      state: "off",
      reason: "Own lint config",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as BaselineConfigView).deviations).toBe(1);

    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const mcp = (await call("get_baseline_config", { project: "MEDI" })).data as BaselineConfigView;
    expect(mcp.items.find((i) => i.id === "eslint.preset.js")).toMatchObject({
      state: "off",
      reason: "Own lint config",
    });

    const log = await app.request("/api/projects/medi/config-changes", { headers: auth() });
    const [change] = (await log.json()) as { id: string; entity: string }[];
    expect(change?.entity).toBe("baseline");
    const revert = await app.request(`/api/projects/medi/config-changes/${change!.id}/revert`, {
      method: "POST",
      headers: auth(),
    });
    expect(revert.status).toBe(200);
    const after = (await call("get_baseline_config", { project: "MEDI" })).data;
    expect((after as BaselineConfigView).deviations).toBe(0);
  });

  it("GivenOffWithNoReason_WhenSetOnTheWebOrMcp_ThenBothRefuse", async () => {
    const { app, grants } = await setup();
    const res = await put(app, "items", { kind: "path", id: "eslint.preset.js", state: "off" });
    expect(res.status).toBe(422);
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const r = await call("set_setting", {
      project: "MEDI",
      setting: "baselineItem",
      value: { kind: "path", id: "eslint.preset.js", state: "keep-local" },
    });
    expect(r.isError).toBe(true);
  });

  it("GivenTheReasonAsTheCallsReason_WhenSetOverMcp_ThenItExplainsTheDeviation", async () => {
    const { app, grants } = await setup();
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const r = await call("set_setting", {
      project: "MEDI",
      setting: "baselineItem",
      value: { kind: "path", id: "eslint.preset.js", state: "keep-local" },
      reason: "Own lint config",
    });
    expect(r.isError).toBe(false);
    expect(
      (r.data as BaselineConfigView).items.find((i) => i.id === "eslint.preset.js"),
    ).toMatchObject({ state: "keep-local", reason: "Own lint config" });
  });

  it("GivenASecurityFloorItem_WhenSetOffOnTheWebOrMcp_ThenForbidden", async () => {
    const { app, grants, configChanges } = await setup();
    const res = await put(app, "items", {
      kind: "path",
      id: ".github/workflows/secret-scan.yml",
      state: "off",
      reason: "noisy",
    });
    expect(res.status).toBe(403);
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const r = await call("set_setting", {
      project: "MEDI",
      setting: "baselineItem",
      value: { kind: "rule", id: "protect-main/deletion", state: "off" },
      reason: "noisy",
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("security floor");
    expect(await configChanges.listForProject("medi")).toEqual([]);
  });

  it("GivenASignedInUserNotOnTheAllowList_WhenTheyWrite_ThenForbiddenAndNothingChanges", async () => {
    const { app, configChanges } = await setup();
    const res = await put(
      app,
      "items",
      { kind: "path", id: "eslint.preset.js", state: "off", reason: "x" },
      "eve",
    );
    expect(res.status).toBe(403);
    const skip = await put(app, "catch-up-skips", { catchUpId: "x", reason: "y" }, "eve");
    expect(skip.status).toBe(403);
    expect(await configChanges.listForProject("medi")).toEqual([]);
  });

  it("GivenAnUnknownCatchUp_WhenSkipped_ThenRefused", async () => {
    const { app, grants } = await setup();
    const res = await put(app, "catch-up-skips", { catchUpId: "no-such-thing", reason: "y" });
    expect(res.status).toBe(422);
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const r = await call("set_setting", {
      project: "MEDI",
      setting: "catchUpSkip",
      value: { catchUp: "no-such-thing" },
      reason: "y",
    });
    expect(r.isError).toBe(true);
  });

  it("GivenProjectChecksOnTheWeb_WhenMcpReadsThem_ThenTheSameAndAPlatformCheckIsRefusedOnBoth", async () => {
    const { app, grants } = await setup();
    const res = await put(app, "required-checks", { checks: ["check-go"] });
    expect(res.status).toBe(200);
    const view = (await res.json()) as BaselineConfigView;
    expect(view.requiredChecks).toEqual(["check-go"]);
    expect(view.platformChecks).toContain("check");
    expect(view.platformChecks).toEqual(BUNDLED_BASELINE_CATALOG.platformChecks);

    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const mcp = (await call("get_baseline_config", { project: "MEDI" })).data as BaselineConfigView;
    expect(mcp.requiredChecks).toEqual(["check-go"]);

    const web = await put(app, "required-checks", { checks: ["check-go", "e2e"] });
    expect(web.status).toBe(422);
    expect(((await web.json()) as { error: string }).error).toMatch(/^e2e is a platform/);
    const r = await call("set_setting", {
      project: "MEDI",
      setting: "requiredChecks",
      value: ["check-go", "e2e"],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("e2e is a platform required check");

    const cleared = await call("set_setting", {
      project: "MEDI",
      setting: "requiredChecks",
      value: [],
    });
    expect((cleared.data as BaselineConfigView).requiredChecks).toEqual([]);
  });

  it("GivenANonOwner_WhenTheySetProjectChecks_ThenForbidden", async () => {
    const { app, configChanges } = await setup();
    const res = await put(app, "required-checks", { checks: ["check-go"] }, "eve");
    expect(res.status).toBe(403);
    expect(await configChanges.listForProject("medi")).toEqual([]);
  });
});
