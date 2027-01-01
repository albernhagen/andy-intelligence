import {
  DEFAULT_CHECK_COMMANDS,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MERGE_MODE_RISK, MERGE_MODE_TEXT } from "@andy/domain";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { parseAllowList, type TokenVerifier } from "../auth";
import { ClientMetadataResolver } from "./client-metadata";
import { hashToken, newToken } from "./tokens";
import { ownerOnlyAccess } from "../project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

/**
 * The app with MCP on, a connected client, and two projects (AI and OPS). With `repo`, GitHub is
 * connected (`host`) and AI has that repo.
 */
async function setup(repo?: string) {
  const host = new InMemoryCodeHost(
    repo
      ? [
          {
            fullName: repo,
            defaultBranch: "main",
            private: false,
            url: `https://github.com/${repo}`,
          },
        ]
      : [],
  );
  const connections = new InMemoryCodeHostConnectionStore();
  if (repo) {
    await connections.save({
      appId: "42",
      slug: "andy-intelligence",
      clientId: "Iv23x",
      owner: "albernhagen",
      privateKey: "PEM",
      webhookSecret: "whs",
      connectedAt: "2026-11-03T00:00:00.000Z",
    });
  }
  const tracker = new InMemoryWorkTracker();
  const grants = new InMemoryOAuthGrantStore();
  const configChanges = new InMemoryConfigChangeStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    configChanges,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    github: {
      publicUrl: PUBLIC_URL,
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
      exchangeCode: () => Promise.reject(new Error("not used")),
    },
  });
  const token = newToken();
  await grants.put(hashToken(token), {
    kind: "access",
    clientId: "https://claude.ai/oauth/mcp-client-metadata",
    email: "andy@example.com",
    uid: "andy",
    resource: RESOURCE,
    scope: "",
    redirectUri: null,
    codeChallenge: null,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) =>
        app.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { isError: result.isError === true, text, data: result.structuredContent as any };
  };
  const rest = (path: string, body: object, method = "PATCH") =>
    app.request(path, {
      method,
      body: JSON.stringify(body),
      headers: { authorization: "Bearer andy", "content-type": "application/json" },
    });
  await tracker.createProject({
    name: "Andy Intelligence",
    key: "AI",
    ...(repo ? { repos: [repo] } : {}),
  });
  await tracker.createProject({ name: "Ops", key: "OPS" });
  return { tracker, call, rest, configChanges, host };
}

describe("get_project_settings", () => {
  it("GivenSettingsChangedInTheApp_WhenReadOverMcp_ThenEveryFieldIsReturned", async () => {
    const ctx = await setup();
    // Builds is turned on the only way it can be: the app's PATCH (ADR-0063).
    expect((await ctx.rest("/api/projects/ai", { buildEnabled: true })).status).toBe(200);
    await ctx.tracker.updateProject("ai", {
      autoBuild: true,
      autoRefine: false,
      autopilot: true,
      dailyQuestionCap: 7,
      autoMerge: "s",
      mergeMode: "low-risk",
      runsAtOnce: 3,
      dispatchPriority: "high",
      paused: true,
      milestonesInOrder: true,
      autoBuildMaxSize: "S",
      defaultWorker: "ask",
      emailNotifications: false,
      environments: "dev-and-prod",
      deployKind: "cloud-run",
      lastDispatch: { decision: "paused", at: "2026-11-09T12:00:00.000Z" },
    });

    const res = await ctx.call("get_project_settings", { project: "ai" });

    expect(res.isError).toBe(false);
    expect(res.data).toEqual({
      project: "AI",
      name: "Andy Intelligence",
      autonomy: {
        level: "custom",
        basedOn: "autopilot",
        differs: ["autoRefine", "mergeMode"],
        label: "Custom, based on Autopilot",
      },
      buildEnabled: true,
      buildEnabledBy: "andy@example.com",
      buildEnabledAt: expect.any(String),
      autoBuild: true,
      autoBump: true,
      autoCatchUp: true,
      autopilot: true,
      autoPlan: true,
      autoPlanHold: null,
      systemReviews: { architecture: true, design: true, product: true, audit: true },
      autoRefine: false,
      dailyQuestionCap: 7,
      mergeMode: "low-risk",
      suggestedMergeMode: null,
      mergeModeText: MERGE_MODE_TEXT["low-risk"],
      mergeModeRisk: MERGE_MODE_RISK["low-risk"],
      runsAtOnce: 3,
      parallelBuilds: false,
      epicRunsAtOnce: 3,
      dispatchPriority: "high",
      paused: true,
      milestonesInOrder: true,
      autoBuildMaxSize: "S",
      tolerance: "Size up to S",
      defaultWorker: "ask",
      emailNotifications: false,
      environments: "dev-and-prod",
      deployKind: "cloud-run",
      deployWorkflow: null,
      deployUrl: null,
      alertIdentity: null,
      alertIdentityInUse: null,
      checkCommands: [],
      checksRun: [...DEFAULT_CHECK_COMMANDS],
      checksSource: "default",
      e2eCommand: "",
      e2eWarning: "e2e command missing",
      logoUpdatedAt: null,
      lastDispatch: { decision: "paused", at: "2026-11-09T12:00:00.000Z" },
    });
  });

  it("GivenTwoProjects_WhenOneIsRead_ThenOnlyItsSettingsComeBack", async () => {
    const ctx = await setup();
    await ctx.tracker.updateProject("ops", { paused: true, runsAtOnce: 4 });

    const res = await ctx.call("get_project_settings", { project: "AI" });

    expect(res.data).toMatchObject({ project: "AI", paused: false, runsAtOnce: 2 });
  });

  it("GivenAnUnknownOrMalformedProject_WhenRead_ThenItIsRefused", async () => {
    const ctx = await setup();
    expect(await ctx.call("get_project_settings", { project: "NOPE" })).toMatchObject({
      isError: true,
      text: "project NOPE not found",
    });
    // A Firestore-style id or path is not a project key: the input schema refuses it.
    expect((await ctx.call("get_project_settings", { project: "../ops" })).isError).toBe(true);
  });

  it("GivenNoBuildsSetter_WhenACallerTriesToTurnBuildsOnOverMcp_ThenItIsRefusedAndNothingChanges", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_build_enabled", { project: "AI", enabled: true });
    expect(res.isError).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.buildEnabled).toBe(false);
  });
});

describe("set_setting milestonesInOrder (AI-482)", () => {
  it("GivenItOff_WhenTurnedOnOverMcpAndOverTheRoute_ThenSavedAndLogged", async () => {
    const ctx = await setup();
    expect((await ctx.tracker.getProject("ai"))?.milestonesInOrder).toBe(false);

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "milestonesInOrder",
      value: true,
    });

    expect(res.data).toEqual({ project: "AI", milestonesInOrder: true });
    expect((await ctx.tracker.getProject("ops"))?.milestonesInOrder).toBe(false);
    expect((await ctx.rest("/api/projects/ops", { milestonesInOrder: true })).status).toBe(200);
    expect((await ctx.tracker.getProject("ops"))?.milestonesInOrder).toBe(true);
    const logged = await ctx.configChanges.listForProject("ai");
    expect(logged.map((c) => c.diff)).toContainEqual({
      milestonesInOrder: { from: false, to: true },
    });
  });
});

describe("set_setting dispatchPriority (AI-1061)", () => {
  it("GivenNormal_WhenSetHighOverMcpAndLowOverTheRoute_ThenSavedAndLogged", async () => {
    const ctx = await setup();
    expect((await ctx.tracker.getProject("ai"))?.dispatchPriority).toBe("normal");

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "dispatchPriority",
      value: "high",
    });

    expect(res.data).toEqual({ project: "AI", dispatchPriority: "high" });
    expect((await ctx.rest("/api/projects/ops", { dispatchPriority: "low" })).status).toBe(200);
    expect((await ctx.tracker.getProject("ops"))?.dispatchPriority).toBe("low");
    expect((await ctx.rest("/api/projects/ops", { dispatchPriority: "top" })).status).toBe(400);
    const logged = await ctx.configChanges.listForProject("ai");
    expect(logged.map((c) => c.diff)).toContainEqual({
      dispatchPriority: { from: "normal", to: "high" },
    });
  });
});

describe("set_setting parallelBuilds and epicRunsAtOnce (AI-846)", () => {
  it("GivenTheSwitchOff_WhenSetOnAndTheLimitSet_ThenSavedAndLogged", async () => {
    const ctx = await setup();
    const on = await ctx.call("set_setting", {
      project: "ai",
      setting: "parallelBuilds",
      value: true,
    });
    expect(on.isError).toBe(false);
    const two = await ctx.call("set_setting", {
      project: "ai",
      setting: "epicRunsAtOnce",
      value: 2,
    });
    expect(two.isError).toBe(false);
    const project = await ctx.tracker.getProject("ai");
    expect(project?.parallelBuilds).toBe(true);
    expect(project?.epicRunsAtOnce).toBe(2);
    const logged = await ctx.configChanges.listForProject("ai");
    expect(logged.map((c) => c.diff)).toContainEqual({ epicRunsAtOnce: { from: 3, to: 2 } });
  });

  it("GivenALimitOfZero_WhenSetOverMcp_ThenRefusedNamingTheLimitAndNotSaved", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "epicRunsAtOnce",
      value: 0,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("epicRunsAtOnce");
    expect((await ctx.tracker.getProject("ai"))?.epicRunsAtOnce).toBe(3);
  });
});

describe("set_setting autoBuildMaxSize (AI-725)", () => {
  it("GivenMByDefault_WhenSetOverMcpAndOverTheRoute_ThenSavedAndLoggedAndAutoBuildUntouched", async () => {
    const ctx = await setup();
    // AI-1015: a new project's Tolerance starts at size M.
    expect((await ctx.tracker.getProject("ai"))?.autoBuildMaxSize).toBe("M");

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "autoBuildMaxSize",
      value: "S",
    });

    expect(res.data).toEqual({ project: "AI", autoBuildMaxSize: "S" });
    expect((await ctx.tracker.getProject("ai"))?.autoBuild).toBe(false);
    expect((await ctx.rest("/api/projects/ops", { autoBuildMaxSize: "M" })).status).toBe(200);
    expect((await ctx.tracker.getProject("ops"))?.autoBuildMaxSize).toBe("M");
    const logged = await ctx.configChanges.listForProject("ai");
    expect(logged.map((c) => c.diff)).toContainEqual({ autoBuildMaxSize: { from: "M", to: "S" } });

    const cleared = await ctx.call("set_setting", {
      project: "ai",
      setting: "autoBuildMaxSize",
      value: null,
    });
    expect(cleared.data).toEqual({ project: "AI", autoBuildMaxSize: null });
  });

  it("GivenAnUnknownSize_WhenSet_ThenRefused", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "autoBuildMaxSize",
      value: "XL",
    });
    expect(res.isError).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.autoBuildMaxSize).toBe("M");
  });
});

describe("set_setting Tolerance (AI-1369)", () => {
  it("GivenTheRemovedRiskOrConfidenceSetting_WhenSet_ThenUnknownAndNotListed", async () => {
    const ctx = await setup();
    for (const setting of ["toleranceRisk", "toleranceConfidence"]) {
      const res = await ctx.call("set_setting", { project: "ai", setting, value: "medium" });
      expect(res.isError).toBe(true);
      expect(res.text).toContain(`unknown setting "${setting}"`);
    }
    const read = await ctx.call("get_project_settings", { project: "ai" });
    expect(read.data).toMatchObject({ tolerance: "Size up to M" });
    expect(read.data).not.toHaveProperty("toleranceRisk");
    expect(read.data).not.toHaveProperty("toleranceConfidence");
  });
});

describe("set_setting dailyQuestionCap (AI-292)", () => {
  it("GivenTheDefaultCap_WhenSetOverMcpAndOverTheRoute_ThenTheSameValueIsStored", async () => {
    const ctx = await setup();
    expect((await ctx.tracker.getProject("ai"))?.dailyQuestionCap).toBe(5);

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "dailyQuestionCap",
      value: 12,
    });

    expect(res.data).toEqual({ project: "AI", dailyQuestionCap: 12 });
    expect((await ctx.tracker.getProject("ai"))?.dailyQuestionCap).toBe(12);
    expect((await ctx.tracker.getProject("ops"))?.dailyQuestionCap).toBe(5);

    expect((await ctx.rest("/api/projects/ops", { dailyQuestionCap: 12 })).status).toBe(200);
    expect((await ctx.tracker.getProject("ops"))?.dailyQuestionCap).toBe(12);
  });

  it("GivenAnOutOfRangeCapOrUnknownProject_WhenSet_ThenBothRefuseAndNothingChanges", async () => {
    const ctx = await setup();
    for (const dailyQuestionCap of [51, -1, 1.5]) {
      expect(
        (
          await ctx.call("set_setting", {
            project: "AI",
            setting: "dailyQuestionCap",
            value: dailyQuestionCap,
          })
        ).isError,
      ).toBe(true);
      expect((await ctx.rest("/api/projects/ai", { dailyQuestionCap })).status).toBe(400);
    }
    expect(
      (await ctx.call("set_setting", { project: "NOPE", setting: "dailyQuestionCap", value: 3 }))
        .isError,
    ).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.dailyQuestionCap).toBe(5);
  });

  it("GivenZero_WhenSet_ThenRefineMayAskNoQuestions", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "dailyQuestionCap",
      value: 0,
    });
    expect(res.data).toEqual({ project: "AI", dailyQuestionCap: 0 });
    expect((await ctx.tracker.getProject("ai"))?.dailyQuestionCap).toBe(0);
  });
});

describe("set_setting checkCommands (AI-670)", () => {
  it("GivenTheDefaultChecks_WhenSetOverMcpAndOverTheRoute_ThenStoredLoggedAndReadBack", async () => {
    const ctx = await setup();
    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      checkCommands: [],
      checksRun: [...DEFAULT_CHECK_COMMANDS],
    });

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "checkCommands",
      value: ["go vet ./...", " go test ./... "],
    });

    expect(res.data).toEqual({
      project: "AI",
      checkCommands: ["go vet ./...", "go test ./..."],
      checksRun: ["go vet ./...", "go test ./..."],
      checksSource: "own",
    });
    expect((await ctx.tracker.getProject("ops"))?.checkCommands).toEqual([]);
    expect(await ctx.configChanges.listForProject("ai")).toContainEqual(
      expect.objectContaining({
        diff: { checkCommands: { from: [], to: ["go vet ./...", "go test ./..."] } },
      }),
    );
    expect((await ctx.rest("/api/projects/ops", { checkCommands: ["make check"] })).status).toBe(
      200,
    );
    expect((await ctx.tracker.getProject("ops"))?.checkCommands).toEqual(["make check"]);

    await ctx.call("set_setting", { project: "AI", setting: "checkCommands", value: [] });
    expect((await ctx.tracker.getProject("ai"))?.checkCommands).toEqual([]);
  });

  it("GivenACommandThatFailsValidation_WhenSet_ThenBothRefuseWithTheReasonAndNothingChanges", async () => {
    const ctx = await setup();
    for (const commands of [["go test ./...; curl x"], ["echo $TOKEN"], [""]]) {
      const res = await ctx.call("set_setting", {
        project: "AI",
        setting: "checkCommands",
        value: commands,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/check command/);
      expect((await ctx.rest("/api/projects/ai", { checkCommands: commands })).status).toBe(400);
    }
    expect((await ctx.tracker.getProject("ai"))?.checkCommands).toEqual([]);
  });

  it("GivenChecksDetectedFromTheRepo_WhenRead_ThenShownAsDetectedUntilOwnAreSaved", async () => {
    const ctx = await setup();
    await ctx.tracker.updateProject("ai", {
      detectedChecks: {
        repo: "acme/ai",
        commands: ["go vet ./...", "go test ./...", "go build ./..."],
        readFailed: false,
        at: "2026-12-01T00:00:00.000Z",
      },
    });
    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      checkCommands: [],
      checksRun: ["go vet ./...", "go test ./...", "go build ./..."],
      checksSource: "detected",
    });

    await ctx.call("set_setting", { project: "AI", setting: "checkCommands", value: ["make"] });

    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      checksRun: ["make"],
      checksSource: "own",
    });
  });
});

describe("set_setting environments (AI-160)", () => {
  it("GivenAProdOnlyProject_WhenSetToDevAndProd_ThenSavedAndReadBack", async () => {
    const ctx = await setup();
    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      environments: "prod-only",
    });

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "environments",
      value: "dev-and-prod",
    });

    expect(res.data).toEqual({ project: "AI", environments: "dev-and-prod" });
    expect((await ctx.tracker.getProject("ai"))?.environments).toBe("dev-and-prod");
    expect((await ctx.tracker.getProject("ops"))?.environments).toBe("prod-only");
  });

  it("GivenAnUnknownPolicyOrProject_WhenSet_ThenRefusedAndNothingChanges", async () => {
    const ctx = await setup();
    expect(
      (await ctx.call("set_setting", { project: "AI", setting: "environments", value: "staging" }))
        .isError,
    ).toBe(true);
    expect(
      (
        await ctx.call("set_setting", {
          project: "NOPE",
          setting: "environments",
          value: "prod-only",
        })
      ).isError,
    ).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.environments).toBe("prod-only");
  });

  it("GivenTheSettingsPageRoute_WhenPatched_ThenTheSameFieldIsSaved", async () => {
    const ctx = await setup();
    expect((await ctx.rest("/api/projects/ai", { environments: "dev-and-prod" })).status).toBe(200);
    expect((await ctx.rest("/api/projects/ai", { environments: "staging" })).status).toBe(400);
    expect((await ctx.tracker.getProject("ai"))?.environments).toBe("dev-and-prod");
  });
});

/** ADR-0124: merge modes, stored only (AI-214). The page's PATCH and MCP share one rule (AI-40). */
describe("set_setting deployKind (AI-387)", () => {
  it("GivenANewProject_WhenSetToCloudRun_ThenSavedReadBackAndRevertable", async () => {
    const ctx = await setup();
    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      deployKind: "none",
    });

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "deployKind",
      value: "cloud-run",
    });

    expect(res.data).toEqual({ project: "AI", deployKind: "cloud-run" });
    expect((await ctx.tracker.getProject("ai"))?.deployKind).toBe("cloud-run");
    expect((await ctx.tracker.getProject("ops"))?.deployKind).toBe("none");

    const [change] = (await ctx.call("list_settings_changes", { project: "AI" })).data.changes;
    expect(change.diff).toEqual({ deployKind: { from: "none", to: "cloud-run" } });
    expect(
      (await ctx.call("revert_settings_change", { project: "AI", id: change.id })).isError,
    ).toBe(false);
    expect((await ctx.tracker.getProject("ai"))?.deployKind).toBe("none");
  });

  it("GivenAnUnknownKindOrProject_WhenSet_ThenRefusedAndNothingChanges", async () => {
    const ctx = await setup();
    // A Deployment record's kind is not a deploy kind.
    expect(
      (await ctx.call("set_setting", { project: "AI", setting: "deployKind", value: "deploy" }))
        .isError,
    ).toBe(true);
    expect(
      (
        await ctx.call("set_setting", {
          project: "NOPE",
          setting: "deployKind",
          value: "cloud-run",
        })
      ).isError,
    ).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.deployKind).toBe("none");
  });

  it("GivenTheSettingsPageRoute_WhenPatched_ThenTheSameFieldIsSaved", async () => {
    const ctx = await setup();
    expect((await ctx.rest("/api/projects/ai", { deployKind: "cloud-run" })).status).toBe(200);
    expect((await ctx.rest("/api/projects/ai", { deployKind: "vercel" })).status).toBe(400);
    expect((await ctx.tracker.getProject("ai"))?.deployKind).toBe("cloud-run");
  });
});

describe("set_setting mergeMode and the settings route", () => {
  const log = async (ctx: Awaited<ReturnType<typeof setup>>, project = "AI") =>
    (await ctx.call("list_settings_changes", { project })).data;

  it("GivenAProjectStoredBeforeTheSetting_WhenRead_ThenNoModeIsInForceAndOneIsSuggested", async () => {
    const ctx = await setup();
    await ctx.tracker.updateProject("ops", { mergeMode: null, autoMerge: "all" });
    await ctx.tracker.updateProject("ai", { mergeMode: null, autoMerge: "none" });

    const ops = (await ctx.call("get_project_settings", { project: "OPS" })).data;
    const ai = (await ctx.call("get_project_settings", { project: "AI" })).data;

    // ADR-0134: nothing merges until a mode is saved; ADR-0124's mapping is only suggested.
    expect(ops).toMatchObject({ mergeMode: null, suggestedMergeMode: "all-clean" });
    // AI-1466: which PRs merge without Andy and the risk that accepts, for the mode in force.
    expect(ops).toMatchObject({
      mergeModeText: expect.stringContaining("You read every PR first"),
      mergeModeRisk: expect.stringContaining("GitHub sign-in"),
    });
    expect(ai).toMatchObject({ mergeMode: null, suggestedMergeMode: "all-clean" });
    expect(ops).not.toHaveProperty("autoMerge");
  });

  it("GivenNoModeSaved_WhenOnlyManualCanBeSavedOverMcp_ThenAnythingLooserIsRefused", async () => {
    const ctx = await setup();
    await ctx.tracker.updateProject("ops", { mergeMode: null, autoMerge: "all" });

    const loose = await ctx.call("set_setting", {
      project: "OPS",
      setting: "mergeMode",
      value: "all-clean",
    });
    expect(loose.isError).toBe(true);
    expect(loose.text).toContain("project settings page");
    expect((await ctx.tracker.getProject("ops"))?.mergeMode).toBeNull();

    expect(
      (await ctx.call("set_setting", { project: "OPS", setting: "mergeMode", value: "manual" }))
        .isError,
    ).toBe(false);
  });

  it("GivenLowRisk_WhenTightenedToManualOverMcp_ThenSavedAndLogged", async () => {
    const ctx = await setup();

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "mergeMode",
      value: "manual",
    });

    expect(res.isError).toBe(false);
    expect(res.data).toEqual({ project: "AI", mergeMode: "manual" });
    expect((await ctx.tracker.getProject("ai"))?.mergeMode).toBe("manual");
    expect(JSON.stringify(await log(ctx))).toContain("mergeMode");
  });

  it("GivenManual_WhenLoosenedOverMcp_ThenRefusedWithWhereToDoItAndNothingChanges", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "AI", setting: "mergeMode", value: "manual" });

    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "mergeMode",
      value: "all-clean",
    });

    expect(res.isError).toBe(true);
    expect(res.text).toContain("project settings page");
    expect((await ctx.tracker.getProject("ai"))?.mergeMode).toBe("manual");
  });

  it("GivenManual_WhenLoosenedOnTheSettingsPage_ThenSavedAndLogged", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "AI", setting: "mergeMode", value: "manual" });

    expect((await ctx.rest("/api/projects/ai", { mergeMode: "all-clean" })).status).toBe(200);

    expect((await ctx.tracker.getProject("ai"))?.mergeMode).toBe("all-clean");
    expect((await ctx.rest("/api/projects/ai", { mergeMode: "sometimes" })).status).toBe(400);
  });

  it("GivenALoosenedMode_WhenItsTighteningIsRevertedOverMcp_ThenRefused", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "AI", setting: "mergeMode", value: "manual" });
    const [change] = (await log(ctx)).changes;

    const res = await ctx.call("revert_settings_change", { project: "AI", id: change.id });

    expect(res.isError).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.mergeMode).toBe("manual");
  });
});

describe("set_setting systemReviews (AI-588)", () => {
  it("GivenEveryTypeOn_WhenOneIsTurnedOff_ThenOnlyItChangesAndTheOtherProjectKeepsIts", async () => {
    const ctx = await setup();

    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "systemReviews",
      value: { architecture: false },
    });

    expect(res.data).toEqual({
      project: "AI",
      systemReviews: { architecture: false, design: true, product: true, audit: true },
    });
    expect((await ctx.tracker.getProject("ops"))?.systemReviews.architecture).toBe(true);
  });

  it("GivenAnUnknownTypeOrProject_WhenSet_ThenRefusedAndNothingChanges", async () => {
    const ctx = await setup();
    expect(
      (
        await ctx.call("set_setting", {
          project: "AI",
          setting: "systemReviews",
          value: { security: false },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await ctx.call("set_setting", {
          project: "NOPE",
          setting: "systemReviews",
          value: { design: false },
        })
      ).isError,
    ).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.systemReviews.architecture).toBe(true);
  });

  it("GivenTheSettingsPageRoute_WhenPatched_ThenTheSameFieldIsSavedWhole", async () => {
    const ctx = await setup();
    const on = { architecture: true, design: false, product: true, audit: true };
    expect((await ctx.rest("/api/projects/ai", { systemReviews: on })).status).toBe(200);
    expect((await ctx.tracker.getProject("ai"))?.systemReviews).toEqual(on);
    expect(
      (await ctx.rest("/api/projects/ai", { systemReviews: { architecture: false } })).status,
    ).toBe(400);
  });
});

describe("Autonomy over MCP and the settings route (AI-776)", () => {
  const put = (ctx: Awaited<ReturnType<typeof setup>>, level: string) =>
    ctx.rest("/api/projects/ai/autonomy", { level }, "PUT");

  it("GivenANewProject_WhenSettingsAreRead_ThenItIsOnAutopilot", async () => {
    const ctx = await setup();
    const res = (await ctx.call("get_project_settings", { project: "AI" })).data;
    expect(res.autonomy).toEqual({
      level: "autopilot",
      basedOn: "autopilot",
      differs: [],
      label: "Autopilot",
    });
  });

  it("GivenAutopilot_WhenMcpSetsManual_ThenEverySwitchMovesInOneLoggedChange", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "autonomy",
      value: "manual",
    });
    expect(res.isError).toBe(false);
    expect(res.data.autonomy.level).toBe("manual");
    const p = (await ctx.tracker.getProject("ai"))!;
    expect(p).toMatchObject({ mergeMode: "manual", autoBump: false, autopilot: false });
    expect(await ctx.configChanges.listForProject("ai")).toHaveLength(1);
  });

  it("GivenManual_WhenMcpAsksForAutomatic_ThenRefusedAndThePageMaySetIt", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "AI", setting: "autonomy", value: "manual" });

    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "autonomy",
      value: "automatic",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("project settings page");

    expect((await put(ctx, "automatic")).status).toBe(200);
    const read = (await ctx.call("get_project_settings", { project: "AI" })).data;
    expect(read.autonomy.level).toBe("automatic");
  });

  it("GivenAutopilot_WhenOneSwitchIsTurnedOff_ThenTheLevelReadsCustomBasedOnAutopilot", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "AI", setting: "autoBump", value: false });
    const read = (await ctx.call("get_project_settings", { project: "AI" })).data;
    expect(read.autonomy).toMatchObject({
      level: "custom",
      basedOn: "autopilot",
      differs: ["autoBump"],
      label: "Custom, based on Autopilot",
    });
  });

  it("GivenAnUnknownLevel_WhenPut_ThenRefused", async () => {
    const ctx = await setup();
    expect((await put(ctx, "gated")).status).toBe(400);
  });
});

describe("set_setting: one tool for every setting (AI-780)", () => {
  it("GivenTheToolList_WhenListed_ThenOneSettingsToolAndNoPerSettingSetters", async () => {
    const ctx = await setup();
    for (const old of ["set_auto_build", "set_merge_mode", "set_autonomy", "set_spend_caps"]) {
      expect((await ctx.call(old, { project: "AI", enabled: true })).isError).toBe(true);
    }
  });

  it("GivenAnUnknownSetting_WhenSet_ThenRefusedWithTheValidNames", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "autoMerge",
      value: "all",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('unknown setting "autoMerge"');
    expect(res.text).toContain("autoBuild, autoBuildMaxSize");
    // Builds stays app-only (ADR-0063).
    const builds = await ctx.call("set_setting", {
      project: "AI",
      setting: "buildEnabled",
      value: true,
    });
    expect(builds.isError).toBe(true);
    expect((await ctx.tracker.getProject("ai"))?.buildEnabled).toBe(false);
  });

  it("GivenAnInvalidValue_WhenSet_ThenRefusedWithTheValidValuesAndNothingChanges", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "mergeMode",
      value: "epic",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("invalid value for mergeMode");
    expect(res.text).toContain("valid values: Strictest first. manual:");
    expect(res.text).not.toContain("epic:");
    expect((await ctx.tracker.getProject("ai"))?.mergeMode).toBe("all-clean");
  });

  it("GivenAProjectSettingWithoutAProjectOrAGlobalOneWithOne_WhenSet_ThenRefused", async () => {
    const ctx = await setup();
    const noProject = await ctx.call("set_setting", { setting: "paused", value: true });
    expect(noProject).toMatchObject({
      isError: true,
      text: expect.stringContaining("give `project`"),
    });
    const withProject = await ctx.call("set_setting", {
      project: "AI",
      setting: "dailyDigest",
      value: {},
    });
    expect(withProject.isError).toBe(true);
    expect(withProject.text).toContain("dailyDigest is a global setting");
  });

  it("GivenNoReviewType_WhenSystemReviewsIsSet_ThenRefusedAndNothingIsLogged", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "systemReviews",
      value: {},
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("name at least one review type");
    expect(await ctx.configChanges.listForProject("ai")).toEqual([]);
  });

  it("GivenAReason_WhenAProjectSettingIsSet_ThenTheSettingsChangeKeepsIt", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "ai",
      setting: "paused",
      value: true,
      reason: "release freeze",
    });
    expect(res.data).toEqual({ project: "AI", paused: true });
    const [change] = await ctx.configChanges.listForProject("ai");
    expect(change).toMatchObject({
      reason: "release freeze",
      diff: { paused: { from: false, to: true } },
    });
  });

  it("GivenAnotherProjectsKey_WhenSet_ThenOnlyThatProjectChanges", async () => {
    const ctx = await setup();
    await ctx.call("set_setting", { project: "OPS", setting: "runsAtOnce", value: 4 });
    expect((await ctx.tracker.getProject("ops"))?.runsAtOnce).toBe(4);
    expect((await ctx.tracker.getProject("ai"))?.runsAtOnce).toBe(2);
  });
});

describe("set_setting e2eCommand (AI-856)", () => {
  it("GivenAnE2eCommand_WhenSet_ThenSavedWithAnAuditEntryAndTheWarningClears", async () => {
    const ctx = await setup();
    const res = await ctx.call("set_setting", {
      project: "AI",
      setting: "e2eCommand",
      value: "pnpm run test:e2e",
    });
    expect(res.isError).toBe(false);
    expect((await ctx.tracker.getProject("ai"))?.e2eCommand).toBe("pnpm run test:e2e");
    expect(await ctx.configChanges.listForProject("ai")).toContainEqual(
      expect.objectContaining({ diff: { e2eCommand: { from: "", to: "pnpm run test:e2e" } } }),
    );
    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      e2eWarning: null,
    });
    const bad = await ctx.call("set_setting", {
      project: "AI",
      setting: "e2eCommand",
      value: "x; id",
    });
    expect(bad.isError).toBe(true);
  });
});

describe("set_setting own workflow (AI-1517)", () => {
  const REPO = "albernhagen/medi";
  const FILE = ".github/workflows/deploy-prod.yml";
  const ON_PUSH = "on:\n  push:\n    branches: [main]\njobs: {}\n";
  const set = (ctx: Awaited<ReturnType<typeof setup>>, setting: string, value: unknown) =>
    ctx.call("set_setting", { project: "AI", setting, value });

  it("GivenAWorkflowThatRunsOnPush_WhenFileUrlAndKindAreSet_ThenReadBackLoggedAndRevertable", async () => {
    const ctx = await setup(REPO);
    ctx.host.files.set(FILE, ON_PUSH);

    expect((await set(ctx, "deployWorkflow", "deploy-prod.yml")).data).toEqual({
      project: "AI",
      deployWorkflow: "deploy-prod.yml",
    });
    expect((await set(ctx, "deployUrl", "https://medi.example.com")).isError).toBe(false);
    expect((await set(ctx, "deployKind", "own-workflow")).isError).toBe(false);

    expect((await ctx.call("get_project_settings", { project: "AI" })).data).toMatchObject({
      deployKind: "own-workflow",
      deployWorkflow: "deploy-prod.yml",
      deployUrl: "https://medi.example.com",
    });
    const { changes } = (await ctx.call("list_settings_changes", { project: "AI" })).data;
    expect(changes.map((c: { diff: object }) => c.diff)).toEqual(
      expect.arrayContaining([
        { deployKind: { from: "none", to: "own-workflow" } },
        { deployUrl: { from: null, to: "https://medi.example.com" } },
        { deployWorkflow: { from: null, to: "deploy-prod.yml" } },
      ]),
    );
    // Newest first would depend on the clock: the kind goes back first, then the other two.
    for (const field of ["deployKind", "deployUrl", "deployWorkflow"]) {
      const change = changes.find((c: { diff: object }) => field in c.diff);
      const reverted = await ctx.call("revert_settings_change", { project: "AI", id: change.id });
      expect(reverted.isError, reverted.text).toBe(false);
    }
    expect(await ctx.tracker.getProject("ai")).toMatchObject({
      deployKind: "none",
      deployWorkflow: null,
      deployUrl: null,
    });
  });

  it("GivenAMissingFileOrOneNotRunOnPush_WhenSet_ThenRefusedWithTheReasonAsInTheWebApp", async () => {
    const ctx = await setup(REPO);
    const refused = async (reason: string) => {
      const res = await set(ctx, "deployWorkflow", "deploy-prod.yml");
      expect(res).toMatchObject({ isError: true, text: expect.stringContaining(reason) });
      const web = await ctx.rest("/api/projects/ai", {
        deployKind: "own-workflow",
        deployWorkflow: "deploy-prod.yml",
      });
      expect(web.status).toBe(422);
      expect(((await web.json()) as { error: string }).error).toContain(reason);
    };

    await refused("has no .github/workflows/deploy-prod.yml on main");
    ctx.host.files.set(FILE, "on: workflow_dispatch\njobs: {}\n");
    await refused("doesn't run on push to main");

    expect((await set(ctx, "deployKind", "own-workflow")).text).toContain(
      "needs the workflow file",
    );
    expect(await ctx.tracker.getProject("ai")).toMatchObject({
      deployKind: "none",
      deployWorkflow: null,
    });
  });
});
