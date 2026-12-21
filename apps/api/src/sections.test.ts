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

  it("GivenAFeaturesFolder_WhenReadOverRestAndMcp_ThenRestHasTheRowsAndMcpOnlyTheFileList", async () => {
    const s = await setup();
    s.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({ sections: { "product.features": "docs/features/" } }),
    );
    s.host.files.set("docs/features/board.md", "# Board\n\nLanes.\n\n**How to use:** open it.\n");
    const viaRest = SectionsView.parse(
      await (await s.call("/api/projects/ai/sections/product")).json(),
    );
    if (!viaRest.readable) throw new Error(viaRest.problem);
    const rest = viaRest.sections.find((x) => x.id === "product.features");
    expect(rest?.features?.map((f) => f.title)).toEqual(["Board"]);
    const viaMcp = await s.mcp("read_sections", { project: "AI", page: "product" });
    const mcp = (viaMcp.data as { sections: Record<string, unknown>[] }).sections.find(
      (x) => x.id === "product.features",
    );
    expect(mcp?.features).toBeUndefined();
    expect(mcp?.entries).toEqual([{ name: "board.md", path: "docs/features/board.md" }]);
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

  it("GivenAnEdit_WhenSavedOverRestThenListedSentAndDiscardedOverMcp_ThenBothSeeTheSameChanges", async () => {
    const s = await setup();
    const put = await s.call("/api/projects/ai/section-changes/product.users", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown: "Andy and his agents." }),
    });
    expect(put.status).toBe(200);
    const listed = await s.mcp("list_section_changes", { project: "AI" });
    expect(listed.isError).toBe(false);
    expect(listed.data).toMatchObject({
      changes: [{ sectionId: "product.users", markdown: "Andy and his agents." }],
      pullRequest: null,
    });
    const sent = await s.mcp("send_section_changes", { project: "AI" });
    expect(sent.data).toMatchObject({ status: "opened" });
    expect(s.host.proposals).toHaveLength(1);
    const edited = await s.mcp("edit_section", {
      project: "AI",
      section: "product.goals",
      markdown: "Ship.",
    });
    expect(edited.isError).toBe(false);
    expect(s.host.docsCommits).toHaveLength(1);
    const over = await s.call("/api/projects/ai/section-changes/product.users", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown: "x".repeat(20_001) }),
    });
    expect(over.status).toBe(422);
    expect(JSON.stringify(await over.json())).toContain("the limit is 20000");
    const gone = await s.mcp("discard_section_change", { project: "AI", section: "product.goals" });
    expect(gone.data).toMatchObject({ changes: [{ sectionId: "product.users" }] });
  });
});
