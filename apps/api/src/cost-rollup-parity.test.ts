import {
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type BoardTicket,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-456: a board card, the roadmap's epics and milestones and the milestone map show the same
 * stored cost totals over REST (what the web reads) and over MCP.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const NOW = "2026-12-01T12:00:00.000Z";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};
const usage = {
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turns: 1,
  wallMs: 1000,
};

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const runs = new InMemoryRunStore();
  const milestones = new InMemoryMilestoneStore();
  const grants = new InMemoryOAuthGrantStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    milestones,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  await tracker.createProject({ name: "AI", key: "AI" });
  await milestones.create({
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "Costs show",
    order: 1,
    status: "approved",
    createdAt: NOW,
    updatedAt: NOW,
  });
  const epic = await tracker.createTicket("ai", { title: "Epic", type: "epic" }, "andy");
  await tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const child = (title: string) => tracker.createTicket("ai", { title, parentId: epic.id }, "andy");
  const [a, b, quiet] = [await child("A"), await child("B"), await child("Quiet")];
  // Past agent tasks, as the first read finds them: one on the subscription, one paid, one with
  // no cost reported.
  const ended = async (
    ticketId: string,
    provider: "claude-sub" | "claude-api",
    costUsd: number | null,
  ) => {
    const run = await runs.create({
      projectId: "ai",
      ticketId,
      step: "refine",
      route: { harness: "claude-code", provider, model: "sonnet" },
      tier: null,
    });
    await runs.update(
      run.id,
      { status: "succeeded", endedAt: NOW, costUsd, usage: costUsd === null ? null : usage },
      ["queued"],
    );
  };
  await ended(a.id, "claude-sub", 1.5);
  await ended(a.id, "claude-api", 0.25);
  await ended(b.id, "claude-sub", null);

  const get = async (path: string) => {
    const res = await app.request(path, { headers: { authorization: "Bearer andy" } });
    expect(res.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return (await res.json()) as any;
  };
  const tool = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  return { epic, a, b, quiet, get, tool };
}

const A_COST = {
  paidCostUsd: 0.25,
  subscriptionCostUsd: 1.5,
  tokensIn: 2000,
  tokensOut: 200,
  completedRuns: 2,
  unknownRuns: 0,
};
const EPIC_COST = { ...A_COST, completedRuns: 3, unknownRuns: 1, partial: false };

describe("cost on the board, the roadmap and the milestone map (AI-456)", () => {
  it("GivenFinishedAgentTasks_WhenTheBoardIsRead_ThenEachCardCarriesItsTotals_SameOverMcp", async () => {
    const { a, b, quiet, get, tool } = await setup();

    const board = (await get("/api/projects/ai/board")) as BoardTicket[];
    const cards = (await tool("board", { project: "AI" })).data.lanes[0].tickets as {
      key: string;
      cost: unknown;
      costMissing: boolean;
    }[];

    const web = (key: string) => board.find((t) => t.key === key)!.summary;
    const mcp = (key: string) => cards.find((t) => t.key === key)!;
    expect(web(a.key).cost).toEqual(A_COST);
    expect(web(b.key).cost).toMatchObject({ completedRuns: 1, unknownRuns: 1 });
    expect(web(quiet.key)).toMatchObject({ cost: null, costMissing: false });
    for (const key of [a.key, b.key, quiet.key]) {
      expect(mcp(key).cost).toEqual(web(key).cost);
      expect(mcp(key).costMissing).toBe(false);
    }
  });

  it("GivenAMilestonesEpic_WhenTheRoadmapIsRead_ThenEpicAndMilestoneSumTheirTickets_SameOverMcp", async () => {
    const { get, tool } = await setup();

    const web = await get("/api/projects/ai/roadmap");
    const mcp = (await tool("roadmap", { project: "AI" })).data;

    expect(web.epics[0].cost).toEqual(EPIC_COST);
    expect(web.milestones[0].cost).toEqual(EPIC_COST);
    expect(mcp.epics[0].cost).toEqual(EPIC_COST);
    expect(mcp.milestones[0].cost).toEqual(EPIC_COST);
  });

  it("GivenAnEpic_WhenTheMilestoneMapIsRead_ThenItsCostMatchesTheRoadmap_SameOverMcp", async () => {
    const { get, tool } = await setup();

    const web = await get("/api/projects/ai/milestone-map");
    const mcp = await tool("milestone_map", { project: "AI" });

    expect(web.epics[0].cost).toEqual(EPIC_COST);
    expect(mcp.data.epics[0].cost).toEqual(EPIC_COST);
    expect(mcp.text).toContain(
      "cost so far $0.25 paid, ~$1.50 subscription use at API prices, 1 unknown",
    );
  });
});
