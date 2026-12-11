import {
  DEFAULT_ROUTING,
  InMemoryConfigChangeStore,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/** AI-239: M9.7: routing settings over REST and MCP, against the in-memory stores. */

const PUBLIC_URL = "https://control-plane.example.run.app";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token === "andy") return { uid: "andy", email: "andy@example.com", emailVerified: true };
    if (token === "eve") return { uid: "eve", email: "eve@example.com", emailVerified: true };
    throw new Error("bad token");
  },
};

// Project AI keeps the Claude API on (AI-435), so its saves send it on.
const aiProviders = () => {
  const p = structuredClone(DEFAULT_ROUTING.providers);
  p["claude-api"].enabled = true;
  return p;
};
const save = (overrides: Record<string, unknown> = {}) => ({
  providers: aiProviders(),
  tiers: structuredClone(DEFAULT_ROUTING.tiers),
  steps: structuredClone(DEFAULT_ROUTING.steps),
  ifUpdatedAt: null,
  ...overrides,
});

async function setup() {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  const changes = new InMemoryConfigChangeStore();
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    configChanges: changes,
    routing,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  const request = (method: string, path: string, body?: unknown, token = "andy") =>
    Promise.resolve(
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  return { request, call, changes, routing };
}

describe("routing settings (AI-239)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenNothingSaved_WhenRead_ThenGlobalDefaultsAndTheProjectFollowsThem", async () => {
    const { request } = await setup();
    const res = await request("GET", "/api/routing");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      global: { tiers: unknown };
      projects: { projectId: string; config: unknown }[];
    };
    expect(body.global.tiers).toEqual(DEFAULT_ROUTING.tiers);
    expect(body.projects).toMatchObject([{ projectId: "ai", config: null }]);
  });

  it("GivenANewProject_WhenCreated_ThenTheGlobalDefaultsAreSavedAsItsOwnRoutingAndLogged", async () => {
    const { request, routing, changes } = await setup();

    const res = await request("POST", "/api/projects", { name: "Website", key: "WEB" });

    expect(res.status).toBe(201);
    expect(await routing.getProject("web")).toMatchObject({
      scope: "project",
      projectId: "web",
      steps: DEFAULT_ROUTING.steps,
    });
    expect(await changes.listForProject("web")).toMatchObject([
      { entity: "routing", reason: "Saved the global defaults when the project was created" },
    ]);
  });

  it("GivenANonClaudeModel_WhenSavedOverRestAndMcp_ThenBothRefuseWithTheReason", async () => {
    const { request, call } = await setup();
    const bad = { harness: "claude-code", provider: "claude-sub", model: "gpt-5" };
    const tiers = { ...DEFAULT_ROUTING.tiers, fast: [bad] };
    const res = await request("PUT", "/api/routing", save({ tiers }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { details: string[] };
    expect(body.details[0]).toContain("agent tool claude-code takes only Claude models");

    const tool = await call("set_setting", {
      setting: "tierRoutes",
      value: { tier: "fast", routes: [bad] },
    });
    expect(tool.isError).toBe(true);
    expect(tool.text).toContain("agent tool claude-code takes only Claude models");
  });

  it("GivenARemovedAgentTool_WhenSavedOverRestAndMcp_ThenBothRefuse", async () => {
    // ADR-0273: Jules is gone; REST names the route, MCP's schema refuses the agent tool.
    const { request, call } = await setup();
    const bad = { harness: "jules", provider: "google-sub", model: "jules" };
    const tiers = { ...DEFAULT_ROUTING.tiers, fast: [bad] };
    const res = await request("PUT", "/api/routing", save({ tiers }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const tool = await call("set_setting", {
      setting: "tierRoutes",
      value: { tier: "fast", routes: [bad] },
    });
    expect(tool.isError).toBe(true);

    // A direct (chat-only) route passes the schema and is refused by name.
    const direct = { harness: "direct", provider: "claude-api", model: "opus" };
    const refused = await request(
      "PUT",
      "/api/routing",
      save({ tiers: { ...DEFAULT_ROUTING.tiers, fast: [direct] } }),
    );
    expect(refused.status).toBe(422);
    const body = (await refused.json()) as { details: string[] };
    expect(body.details[0]).toContain("run on agent tool claude-code only");
  });

  it("GivenAProjectTurningAProviderGlobalEnablesOff_WhenSaved_ThenStored", async () => {
    const { request } = await setup();
    const providers = aiProviders();
    providers["claude-sub"].enabled = false;
    const res = await request("PUT", "/api/projects/ai/routing", save({ providers }));
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { providers: Record<string, { enabled: boolean }> }).providers[
        "claude-sub"
      ]!.enabled,
    ).toBe(false);
  });

  it("GivenProjectAITurningClaudeApiOff_WhenSaved_Then422", async () => {
    const { request } = await setup();
    const providers = aiProviders();
    providers["claude-api"].enabled = false;
    const res = await request("PUT", "/api/projects/ai/routing", save({ providers }));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { details: string[] }).details).toContain(
      "provider claude-api stays on for this project",
    );
  });

  it("GivenAnAcceptedSave_WhenSaved_ThenOneConfigChangeNamesWhoAndWhat", async () => {
    const { request, changes } = await setup();
    const steps = { ...DEFAULT_ROUTING.steps, refine: "cheap" };
    const res = await request(
      "PUT",
      "/api/projects/ai/routing",
      save({ steps, reason: "cheaper" }),
    );
    expect(res.status).toBe(200);
    const log = await changes.listForProject("ai");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      entity: "routing",
      entityId: "ai",
      actor: "andy",
      reason: "cheaper",
    });
    expect(Object.keys(log[0]!.diff)).toEqual([
      "providers",
      "tiers",
      "steps",
      "modes",
      "sizeTiers",
    ]);
  });

  it("GivenAStaleRead_WhenSaved_ThenConflict", async () => {
    const { request } = await setup();
    const steps = { ...DEFAULT_ROUTING.steps, refine: "cheap" };
    expect((await request("PUT", "/api/routing", save({ steps }))).status).toBe(200);
    expect((await request("PUT", "/api/routing", save())).status).toBe(409);
  });

  it("GivenSomeoneWhoIsntTheOwner_WhenTheyCallAWriteRoute_ThenForbidden", async () => {
    const { request } = await setup();
    expect((await request("PUT", "/api/routing", save(), "eve")).status).toBe(403);
    expect((await request("PUT", "/api/projects/ai/routing", save(), "eve")).status).toBe(403);
  });

  it("GivenGetRoutingOverMcp_WhenCalled_ThenItListsTheTiersAndTheirRoutes", async () => {
    const { call } = await setup();
    const result = await call("get_routing", { project: "ai" });
    expect(result.isError).toBe(false);
    expect(result.data.global.tiers.fast).toEqual([
      { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
    ]);
    expect(result.data.global.tiers.frontier[0].model).toBe("fable");
    expect(result.data.project).toMatchObject({ key: "AI", config: null });
  });

  it("GivenAProjectOnTheDefaults_WhenConfirmedOverRest_ThenItsOwnRoutingIsSavedAndTheSetupStepIsDone", async () => {
    const { request, changes } = await setup();
    const routingStep = async () => {
      const res = await request("GET", "/api/projects/ai/onboarding");
      const body = (await res.json()) as { steps: { key: string; status: string }[] };
      return body.steps.find((s) => s.key === "model_routing")?.status;
    };

    const res = await request("POST", "/api/projects/ai/routing/confirm");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ scope: "project", projectId: "ai" });
    expect(await routingStep()).toBe("done");
    expect(await changes.listForProject("ai")).toHaveLength(1);
    // Again: confirmed already, nothing more is saved or logged.
    expect((await request("POST", "/api/projects/ai/routing/confirm")).status).toBe(200);
    expect(await changes.listForProject("ai")).toHaveLength(1);
    expect(
      (await request("POST", "/api/projects/ai/routing/confirm", undefined, "eve")).status,
    ).toBe(403);
    expect((await request("POST", "/api/projects/nope/routing/confirm")).status).toBe(404);
  });

  it("GivenConfirmRoutingOverMcp_WhenCalled_ThenSavedAndTheStepsComeInTwoGroups", async () => {
    const { call, changes } = await setup();
    const before = await call("get_routing", { project: "ai" });
    expect(before.data.project.config).toBeNull();
    expect(Object.keys(before.data.project.stepGroups.chat)).toContain("brief-chat");
    expect(before.data.project.stepGroups.background.build).toBe(DEFAULT_ROUTING.steps.build);

    const result = await call("confirm_routing", { project: "ai" });

    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ confirmed: true, config: { scope: "project" } });
    expect(Object.keys(result.data.stepGroups)).toEqual(["chat", "background"]);
    expect((await call("get_routing", { project: "ai" })).data.project.config).not.toBeNull();
    expect(await changes.listForProject("ai")).toHaveLength(1);
    const setupRead = await call("project_setup", { project: "ai" });
    expect(
      setupRead.data.onboarding.steps.find((s: { key: string }) => s.key === "model_routing")
        .status,
    ).toBe("done");
  });

  it("GivenSetTierRoutesOverMcp_WhenValid_ThenSavedAndLogged", async () => {
    const { call, changes } = await setup();
    const result = await call("set_setting", {
      project: "ai",
      setting: "tierRoutes",
      value: {
        tier: "cheap",
        routes: [{ harness: "claude-code", provider: "claude-sub", model: "sonnet" }],
      },
      reason: "pin cheap",
    });
    expect(result.isError).toBe(false);
    expect(result.data.scope).toBe("project");
    expect((await changes.listForProject("ai"))[0]).toMatchObject({ entity: "routing" });
  });

  it("GivenOneProjectAsked_WhenRead_ThenOnlyThatProject", async () => {
    const { request } = await setup();
    const res = await request("GET", "/api/routing?projectId=ai");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: { projectId: string }[]; truncated: boolean };
    expect(body.projects.map((p) => p.projectId)).toEqual(["ai"]);
    expect(body.truncated).toBe(false);
    expect((await request("GET", "/api/routing?projectId=ops")).status).toBe(404);
  });

  it("GivenProviderAndStepEditsOverMcp_WhenCalled_ThenSavedOrRefusedWithTheReason", async () => {
    const { call } = await setup();
    const off = { ...DEFAULT_ROUTING.providers["claude-api"], enabled: false };
    const refused = await call("set_setting", {
      project: "ai",
      setting: "providerRouting",
      value: { provider: "claude-api", settings: off },
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("provider claude-api stays on for this project");
    const step = await call("set_setting", {
      setting: "stepTier",
      value: { step: "review", tier: "cheap" },
    });
    expect(step.isError).toBe(false);
    expect(step.data.steps.review).toBe("cheap");
  });

  it("GivenAStepSetToAgentOverMcp_WhenTheWebSavesWithoutModes_ThenTheModeStays", async () => {
    const { call, request } = await setup();
    const set = await call("set_setting", {
      project: "ai",
      setting: "stepMode",
      value: { step: "brief", mode: "agent" },
    });
    expect(set.isError).toBe(false);
    expect(set.data.modes).toEqual({
      brief: "agent",
      plan: "inline",
      ideate: "inline",
      refine: "inline",
      epic: "inline",
      chat: "inline",
    });
    const read = await call("get_routing", { project: "AI" });
    expect(read.data.project.effective.modes.brief).toBe("agent");
    const { updatedAt } = set.data as { updatedAt: string };
    const res = await request("PUT", "/api/projects/ai/routing", save({ ifUpdatedAt: updatedAt }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { modes: Record<string, string> }).modes.brief).toBe("agent");
    const bad = await call("set_setting", {
      project: "ai",
      setting: "stepMode",
      value: { step: "build", mode: "inline" },
    });
    expect(bad.isError).toBe(true);
  });

  it("GivenTheChatSetOverMcp_WhenRead_ThenItsModeAndTierMatchTheWebs", async () => {
    const { call } = await setup();
    const mode = await call("set_setting", {
      project: "ai",
      setting: "stepMode",
      value: { step: "chat", mode: "agent" },
    });
    expect(mode.isError).toBe(false);
    const tier = await call("set_setting", {
      project: "ai",
      setting: "stepTier",
      value: { step: "chat", tier: "fast" },
    });
    expect(tier.isError).toBe(false);
    const read = await call("get_routing", { project: "AI" });
    expect(read.data.project.effective.modes.chat).toBe("agent");
    expect(read.data.project.effective.steps.chat).toBe("fast");
  });

  it("GivenLSetToFrontierOverMcp_WhenTheWebSavesWithoutSizeTiers_ThenItStays", async () => {
    const { call, request } = await setup();
    const set = await call("set_setting", {
      project: "ai",
      setting: "sizeTier",
      value: { size: "L", tier: "frontier" },
    });
    expect(set.isError).toBe(false);
    expect(set.data.sizeTiers).toEqual({ S: "fast", M: "strong", L: "frontier" });
    const read = await call("get_routing", { project: "AI" });
    expect(read.data.project.effective.sizeTiers.L).toBe("frontier");
    const { updatedAt } = set.data as { updatedAt: string };
    const res = await request("PUT", "/api/projects/ai/routing", save({ ifUpdatedAt: updatedAt }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sizeTiers: Record<string, string> };
    expect(body.sizeTiers.L).toBe("frontier");
    const bad = await call("set_setting", {
      project: "ai",
      setting: "sizeTier",
      value: { size: "XL", tier: "fast" },
    });
    expect(bad.isError).toBe(true);
  });

  it("GivenAProjectsFirstRoutingSave_WhenRevertedFromItsSettingsLog_ThenA409SayingWhy", async () => {
    const { request, changes } = await setup();
    const steps = { ...DEFAULT_ROUTING.steps, refine: "cheap" };
    await request("PUT", "/api/projects/ai/routing", save({ steps }));
    const [change] = await changes.listForProject("ai");
    const res = await request("POST", `/api/projects/ai/config-changes/${change!.id}/revert`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("first save");
  });

  it("GivenAProjectsLaterRoutingSave_WhenRevertedFromItsSettingsLog_ThenTheRoutingIsBack", async () => {
    const { request, changes } = await setup();
    const first = await request(
      "PUT",
      "/api/projects/ai/routing",
      save({ steps: { ...DEFAULT_ROUTING.steps, refine: "cheap" } }),
    );
    const { updatedAt } = (await first.json()) as { updatedAt: string };
    await request(
      "PUT",
      "/api/projects/ai/routing",
      save({ steps: { ...DEFAULT_ROUTING.steps, refine: "strong" }, ifUpdatedAt: updatedAt }),
    );
    // By content, not position: two saves in one millisecond tie on time.
    const latest = (await changes.listForProject("ai")).find(
      (c) => (c.diff.steps as { to: { refine: string } }).to.refine === "strong",
    );
    const res = await request("POST", `/api/projects/ai/config-changes/${latest!.id}/revert`);
    expect(res.status).toBe(200);
    const view = (await (await request("GET", "/api/routing?projectId=ai")).json()) as {
      projects: { config: { steps: { refine: string } } }[];
    };
    expect(view.projects[0]!.config.steps.refine).toBe("cheap");
  });

  it("GivenGlobalSaves_WhenListedAndRevertedOverRest_ThenTheLogShowsBothAndTheRoutingIsBack", async () => {
    const { request } = await setup();
    await request(
      "PUT",
      "/api/routing",
      save({ steps: { ...DEFAULT_ROUTING.steps, refine: "cheap" } }),
    );
    const listed = await request("GET", "/api/routing/changes");
    expect(listed.status).toBe(200);
    const [change] = (await listed.json()) as { id: string; entityId: string }[];
    expect(change!.entityId).toBe("global");
    const res = await request("POST", `/api/routing/changes/${change!.id}/revert`);
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { config: { steps: { refine: string } } }).config.steps.refine,
    ).toBe("fast");
    const after = (await (await request("GET", "/api/routing/changes")).json()) as unknown[];
    expect(after).toHaveLength(2);
    expect((await request("POST", `/api/routing/changes/${change!.id}/revert`)).status).toBe(409);
  });

  it("GivenGlobalChangesOverMcp_WhenListedAndReverted_ThenBothToolsWork", async () => {
    const { call } = await setup();
    await call("set_setting", { setting: "stepTier", value: { step: "review", tier: "cheap" } });
    const listed = await call("list_routing_changes");
    expect(listed.isError).toBe(false);
    const id = listed.data.changes[0].id as string;
    const reverted = await call("revert_routing_change", { id });
    expect(reverted.isError).toBe(false);
    expect(reverted.data.config.steps.review).toBe("fast");
    expect(reverted.data.reverted.status).toBe("reverted");
  });
});
