import { InMemoryOAuthGrantStore, SectionsView } from "@andy/contracts";
import { SECTION_MAP_PATH } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/** AI-738: the sections read over REST and MCP, in-process with the fake host. */

const PUBLIC_URL = "https://ai.example.com";

async function setup(canRead = true) {
  const grants = new InMemoryOAuthGrantStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      projectAccess: { canRead: async () => canRead },
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  t.host.files.set(
    SECTION_MAP_PATH,
    JSON.stringify({ sections: { "product.users": "docs/product/brief.md#users" } }),
  );
  t.host.files.set("docs/product/brief.md", "# Brief\n## Users\nAndy only.\n## Goals\nShip.\n");
  return { ...t, mcp: await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`) };
}

describe("sections routes and tools", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAMappedSection_WhenReadOverRestAndMcp_ThenTheSameSections", async () => {
    const s = await setup();
    const res = await s.call("/api/projects/ai/sections/product");
    expect(res.status).toBe(200);
    const viaRest = SectionsView.parse(await res.json());
    if (!viaRest.readable) throw new Error(viaRest.problem);
    const viaMcp = await s.mcp("read_sections", { project: "AI", page: "product" });
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.data).toEqual(viaRest);
    expect(viaRest).toMatchObject({ readable: true, page: "product", layout: "repo" });
    expect(viaRest.sections[1]).toMatchObject({
      id: "product.users",
      path: "docs/product/brief.md#users",
      state: "present",
      markdown: "Andy only.",
      lastConfirmed: null,
    });
    expect(viaRest.sections[2]).toMatchObject({
      id: "product.goals",
      state: "missing",
      path: "docs/product/goals.md",
    });
  });

  it("GivenNotAPage_WhenRead_Then400", async () => {
    const s = await setup();
    expect((await s.call("/api/projects/ai/sections/state")).status).toBe(400);
  });

  it("GivenACallerWithoutAccess_WhenReadOverRestOrMcp_ThenNotFoundAndNothingIsRead", async () => {
    const s = await setup(false);
    const read = vi.spyOn(s.host, "readFile");
    expect((await s.call("/api/projects/ai/sections/architecture")).status).toBe(404);
    const viaMcp = await s.mcp("read_sections", { project: "AI", page: "architecture" });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.text).toContain("not found");
    expect(read).not.toHaveBeenCalled();
  });
});
