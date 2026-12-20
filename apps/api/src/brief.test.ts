import { BRIEF_PATH } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryOAuthGrantStore } from "@andy/contracts";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/** AI-373: the brief reads end to end in-process, with the code host fake (writes: AI-960 removed). */

async function setup(connected = true) {
  const t = githubApp();
  if (connected) await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  return t;
}

describe("GET /api/projects/{projectId}/brief", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenNoBrief_WhenAndyReads_ThenNotOnTheDefaultBranch", async () => {
    const s = await setup();
    const res = await s.call("/api/projects/ai/brief");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ readable: true, onDefaultBranch: false });
  });

  it("GivenAMergedBrief_WhenRead_ThenOnTheDefaultBranch", async () => {
    const s = await setup();
    s.host.files.set(BRIEF_PATH, "# Project brief");
    expect(await (await s.call("/api/projects/ai/brief")).json()).toEqual({
      readable: true,
      onDefaultBranch: true,
    });
  });

  it("GivenTheOldWriteRoutes_WhenCalled_ThenTheyAreGone", async () => {
    const s = await setup();
    for (const path of ["brief", "brief/edit", "brief/chat", "brief/draft/agent-task"]) {
      const res = await s.call(`/api/projects/ai/${path}`, { method: "POST", body: "{}" });
      expect(res.status).toBe(404);
    }
  });

  it("GivenAProjectWithNoRepo_WhenRead_Then200UnreadableWithTheReason", async () => {
    const s = await setup();
    await s.tracker.createProject({ name: "Ops", key: "OPS" });
    const res = await s.call("/api/projects/ops/brief");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      readable: false,
      problem: "project OPS has no repo",
    });
  });

  it("GivenNoSuchProject_WhenRead_Then404", async () => {
    const s = await setup();
    expect((await s.call("/api/projects/nope/brief")).status).toBe(404);
  });

  it("GivenGitHubNotConnected_WhenRead_ThenUnreadableWithTheReason", async () => {
    const s = await setup(false);
    expect(await (await s.call("/api/projects/ai/brief")).json()).toMatchObject({
      readable: false,
    });
  });
});

describe("MCP brief_status (AI-373 parity with GET /api/projects/{projectId}/brief)", () => {
  const PUBLIC_URL = "https://control-plane.example.run.app";

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAMergedBrief_WhenReadOverMcpAndRest_ThenTheSameState", async () => {
    const grants = new InMemoryOAuthGrantStore();
    const t = githubApp(
      {},
      { mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() } },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    t.host.files.set(BRIEF_PATH, "# Project brief");
    const call = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
    const viaMcp = await call("brief_status", { project: "ai" });
    const viaRest = await (await t.call("/api/projects/ai/brief")).json();
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.data).toEqual(viaRest);
    expect(viaMcp.data).toMatchObject({ onDefaultBranch: true });
  });
});
