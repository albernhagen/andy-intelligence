import { InMemoryCodeHost, InMemoryOAuthGrantStore, InMemoryWorkTracker } from "@andy/contracts";
import { ProjectService } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { ClientMetadataResolver } from "../mcp/client-metadata";
import { mcpCaller } from "../mcp/test-client";
import { run, type ToolDeps } from "../mcp/tool-deps";
import { registerProjectTools } from "../mcp/tools-projects";
import { RepoChoicesReader } from "./repo-choices";
import { GitHubConnection } from "./connection";
import { PUBLIC_URL, REPO, createdApp, githubApp, repo } from "./test-app";

/** AI-562: the Add project picker over REST, and MCP list_installed_repos / create_project parity. */

async function setup(connected = true) {
  const grants = new InMemoryOAuthGrantStore();
  const t = githubApp(
    {},
    { mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() } },
  );
  if (connected) await t.connections.save({ ...createdApp, connectedAt: "2026-12-05T00:00:00Z" });
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async () => {
    const res = await t.call("/api/github/repos");
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { ...t, mcp, rest };
}

describe("Add project repo picker (AI-562)", () => {
  it("GivenNothingConnected_WhenRead_ThenNoReposAndAPlainNewRepoLink", async () => {
    const { rest, mcp } = await setup(false);
    const viaRest = await rest();
    expect(viaRest.status).toBe(200);
    expect(viaRest.body).toEqual({
      connected: false,
      installUrl: null,
      newRepoUrl: "https://github.com/new?visibility=public",
      repos: [],
    });
    expect((await mcp("list_installed_repos")).data).toEqual(viaRest.body);
  });

  it("GivenInstalledRepos_WhenRead_ThenEachShowsItsOwnerProjectAndSuggestion", async () => {
    const { rest, mcp, host, tracker } = await setup();
    host.install(repo("albernhagen/trail-log"));
    await tracker.createProject({ key: "AI", name: "Andy Intelligence", repos: [REPO] });

    const viaRest = await rest();
    expect(viaRest.body).toMatchObject({
      connected: true,
      installUrl: "https://github.com/apps/andy-intelligence/installations/new",
      newRepoUrl: "https://github.com/new?owner=albernhagen&visibility=public",
      repos: [
        { fullName: REPO, project: "AI", suggested: { name: "Andy Intelligence", key: "AI2" } },
        {
          fullName: "albernhagen/trail-log",
          project: null,
          suggested: { name: "Trail Log", key: "TL" },
        },
      ],
    });
    expect((await mcp("list_installed_repos")).data).toEqual(viaRest.body);
  });

  it("GivenNoSignIn_WhenRead_Then401", async () => {
    const { call } = await setup();
    expect((await call("/api/github/repos", {}, null)).status).toBe(401);
  });

  it("GivenACallerOffTheAllowList_WhenRead_ThenRefused", async () => {
    const { call } = await setup();
    expect((await call("/api/github/repos", {}, "stranger")).status).toBe(403);
  });

  it("GivenOnlyARepo_WhenCreatedOverMcp_ThenKeyAndNameAreTheSuggestedOnes", async () => {
    const { mcp, host } = await setup();
    host.install(repo("albernhagen/trail-log"));
    const created = await mcp("create_project", { repos: ["albernhagen/trail-log"] });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({
      key: "TL",
      name: "Trail Log",
      repos: ["albernhagen/trail-log"],
    });
  });

  it("GivenARepoAndAKey_WhenCreatedOverMcp_ThenOnlyTheNameIsFilled", async () => {
    const { mcp, host } = await setup();
    host.install(repo("albernhagen/trail-log"));
    const created = await mcp("create_project", { key: "RUN", repos: ["albernhagen/trail-log"] });
    expect(created.data).toMatchObject({ key: "RUN", name: "Trail Log" });
  });

  it("GivenNoRepoAndNoKey_WhenCreatedOverMcp_ThenRefusedWithTheReason", async () => {
    const { mcp } = await setup();
    const created = await mcp("create_project", { name: "Website" });
    expect(created.isError).toBe(true);
    expect(created.text).toBe("key and name are required when no repo is given");
  });

  it("GivenACallerWhoIsNotTheOwner_WhenTheMcpToolsAreCalled_ThenBothAreRefusedBeforeAnyRead", async () => {
    const tracker = new InMemoryWorkTracker();
    let reads = 0;
    const counted = {
      listProjects: async () => {
        reads++;
        return tracker.listProjects();
      },
    };
    const host = new InMemoryCodeHost([repo("albernhagen/trail-log")]);
    const connections = {
      get: async () => ({ ...createdApp, connectedAt: "2026-12-05T00:00:00Z" }),
    };
    const connection = new GitHubConnection(connections as never, () => host);
    const handlers = new Map<
      string,
      (args: object) => Promise<{ isError?: boolean; content: unknown }>
    >();
    const server = {
      registerTool: (
        name: string,
        _config: unknown,
        cb: (args: object) => Promise<{ isError?: boolean; content: unknown }>,
      ) => {
        handlers.set(name, cb);
      },
    } as unknown as McpServer;
    for (const actor of ["system", "agent:run-1"] as const) {
      handlers.clear();
      registerProjectTools(
        server,
        {
          tracker: { ...tracker, listProjects: counted.listProjects } as never,
          projects: new ProjectService(tracker, null),
          repoChoices: new RepoChoicesReader(counted, connection),
          actor,
        } as unknown as ToolDeps,
        run,
      );
      const listed = await handlers.get("list_installed_repos")!({});
      expect(listed.isError).toBe(true);
      const created = await handlers.get("create_project")!({ repos: ["albernhagen/trail-log"] });
      expect(created.isError).toBe(true);
    }
    expect(reads).toBe(0);
    expect(await tracker.listProjects()).toEqual([]);
  });
});
