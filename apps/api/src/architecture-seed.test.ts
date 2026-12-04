import { InMemoryOAuthGrantStore, type BriefAnswers } from "@andy/contracts";
import { AGENTS_PATH, BRIEF_PATH, OVERVIEW_PATH, renderBrief } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/** AI-494: the architecture foundation's routes and MCP tools, in-process with the fake host. */

const PUBLIC_URL = "https://ai.example.com";

const answers: BriefAnswers = {
  projectName: "Trail log",
  idea: "A log of trail runs.",
  problem: "Runs hide in a watch app.",
  users: "Andy only.",
  business: "None.",
  vision: "Every run logged.",
  goals: ["Zero typing"],
  nonGoals: [],
  stack: "TypeScript.",
  cloud: "GCP.",
  environments: "Prod only.",
  constraints: "Public repo.",
  qualityBar: "Tests green.",
  openQuestions: [],
};

async function setup() {
  const grants = new InMemoryOAuthGrantStore();
  const t = githubApp(
    {},
    { mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() } },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const rendered = renderBrief(answers);
  t.host.files.set(BRIEF_PATH, rendered.ok ? rendered.markdown : "");
  t.host.files.set(AGENTS_PATH, "# Agent rules\n");
  return { ...t, mcp: await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`) };
}

describe("architecture foundation routes and tools", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAMergedBrief_WhenReadOverMcpAndRest_ThenTheSameState", async () => {
    const s = await setup();
    const viaRest = await (await s.call("/api/projects/ai/architecture")).json();
    const viaMcp = await s.mcp("architecture_status", { project: "ai" });
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.data).toEqual(viaRest);
    expect(viaRest).toMatchObject({
      readable: true,
      briefOnDefaultBranch: true,
      blocked: null,
      files: [
        { path: OVERVIEW_PATH, state: "missing" },
        { state: "missing" },
        { state: "missing" },
      ],
    });
  });

  it("GivenSomethingMissing_WhenPostedThenPostedAgainAfterMerge_Then201Then200", async () => {
    const s = await setup();
    const res = await s.call("/api/projects/ai/architecture", { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      status: "opened",
      pullRequest: { number: 1000 },
      files: [
        OVERVIEW_PATH,
        "docs/architecture/adr/0001-architecture-from-the-brief.md",
        AGENTS_PATH,
      ],
    });
    // The PR merged: every file is on the default branch.
    for (const f of [
      s.host.proposals[0]!.proposal,
      ...(s.host.proposals[0]!.proposal.extraFiles ?? []),
    ]) {
      s.host.files.set(f.path, f.content);
    }
    const again = await s.call("/api/projects/ai/architecture", { method: "POST" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "nothing_to_do", reason: "nothing is missing" });
  });

  it("GivenSomethingMissing_WhenSeededOverMcp_ThenAPrOpens", async () => {
    const s = await setup();
    const res = await s.mcp("seed_architecture", { project: "AI" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ status: "opened" });
    expect(s.host.proposals).toHaveLength(1);
  });
});
