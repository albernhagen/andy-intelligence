import {
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-457: the roadmap's and the board's cost estimates for unfinished work are the same over
 * REST (what the web reads) and over MCP, and come from finished tickets of the same size.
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
  await tracker.createProject({ name: "Ops", key: "OPS" });
  await milestones.create({
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "Estimates show",
    order: 1,
    status: "approved",
    createdAt: NOW,
    updatedAt: NOW,
  });
  const epic = await tracker.createTicket("ai", { title: "Epic", type: "epic" }, "andy");
  await tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const ticket = async (projectId: string, title: string, size: "S" | "M" | null) => {
    const t = await tracker.createTicket(
      projectId,
      { title, parentId: projectId === "ai" ? epic.id : null },
      "andy",
    );
    if (size) await tracker.updateTicket(projectId, t.id, { fields: { size } }, "andy");
    return t;
  };
  /** A finished ticket of a size whose one agent task cost `costUsd`. */
  const finished = async (projectId: string, size: "S" | "M", costUsd: number) => {
    const t = await ticket(projectId, `Done ${size} ${costUsd}`, size);
    const run = await runs.create({
      projectId,
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    });
    await runs.update(run.id, { status: "succeeded", endedAt: NOW, costUsd, usage }, ["queued"]);
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
  };
  // AI has three finished M tickets and no finished S; Ops has three finished S.
  for (const usd of [1, 2, 3]) await finished("ai", "M", usd);
  for (const usd of [0.2, 0.4, 0.6]) await finished("ops", "S", usd);
  const medium = await ticket("ai", "Next medium", "M");
  const small = await ticket("ai", "Next small", "S");
  const unsized = await ticket("ai", "No size", null);

  const get = async (path: string) => {
    const res = await app.request(path, { headers: { authorization: "Bearer andy" } });
    expect(res.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return (await res.json()) as any;
  };
  const tool = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  return { medium, small, unsized, get, tool };
}

const M = { lowUsd: 1.5, highUsd: 2.5, samples: 3, from: "project" };
const S = { lowUsd: 0.3, highUsd: 0.5, samples: 3, from: "all" };
// One M (1.5 to 2.5) and one S (0.3 to 0.5); the ticket with no size is counted, not guessed.
const REMAINING = {
  remainingLowUsd: 1.8,
  remainingHighUsd: 3,
  estimatedTickets: 2,
  unestimatedTickets: 1,
};

describe("cost estimates on the roadmap and the board (AI-457)", () => {
  it("GivenFinishedTicketsOfASize_WhenTheRoadmapIsRead_ThenEpicAndMilestoneSayWhatIsLeft_SameOverMcp", async () => {
    const { get, tool } = await setup();

    const web = await get("/api/projects/ai/roadmap");
    const mcp = (await tool("roadmap", { project: "AI" })).data;

    // S has no finished ticket in AI, so its range comes from every readable project.
    expect(web.estimates).toEqual({ S, M, L: null });
    expect(web.epics[0].estimate).toEqual(REMAINING);
    expect(web.milestones[0].estimate).toEqual(REMAINING);
    expect(mcp.estimates).toEqual(web.estimates);
    expect(mcp.epics[0].estimate).toEqual(REMAINING);
    expect(mcp.milestones[0].estimate).toEqual(REMAINING);
    // Every project's roadmap carries the same figures.
    const all = (await get("/api/roadmap")).projects.find(
      (p: { projectKey: string }) => p.projectKey === "AI",
    );
    expect(all.epics[0].estimate).toEqual(REMAINING);
  });

  it("GivenAnUnfinishedTicket_WhenTheBoardToolIsRead_ThenItsCardCarriesItsSizesRange_OrNull", async () => {
    const { medium, small, unsized, tool } = await setup();

    const board = (await tool("board", { project: "AI" })).data;
    const cards = board.lanes.flatMap(
      (l: { tickets: { key: string; estimate: unknown }[] }) => l.tickets,
    ) as { key: string; estimate: unknown }[];
    const estimate = (key: string) => cards.find((c) => c.key === key)!.estimate;

    expect(board.estimates).toEqual({ S, M, L: null });
    expect(estimate(medium.key)).toEqual(M);
    expect(estimate(small.key)).toEqual(S);
    expect(estimate(unsized.key)).toBeNull();
  });
});
