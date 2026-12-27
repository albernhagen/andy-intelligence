import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  type IdeaReview,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";

/** AI-1292: Board → Ideas' review end to end in-process: fake model, ledger and routing. */

const usage = {
  inputTokens: 2_000,
  outputTokens: 300,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const REVIEW = "/api/projects/web/ideas/review";

async function setup(opts: { on?: boolean } = {}) {
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel(
    {
      chunks: [],
      usage,
      toolInput: {
        summary: "One idea already shipped.",
        recommendations: [
          { key: "WEB-1", move: "drop", reason: "Shipped in WEB-2." },
          { key: "WEB-99", move: "up_next", reason: "Not an idea." },
        ],
      },
    },
    true,
  );
  if (opts.on ?? true) {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
        },
      },
      null,
    );
  }
  const t = githubApp(
    {},
    {
      mcp: {
        publicUrl: PUBLIC_URL,
        grants: new InMemoryOAuthGrantStore(),
        clients: new ClientMetadataResolver(),
      },
      spendLedger: new InMemorySpendLedger(),
      chatModel: model,
      routing,
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  // Not project AI: its Claude API provider is always on (AI-435), and a test turns it off.
  await t.tracker.createProject({ name: "Web", key: "WEB", repos: [REPO] });
  const idea = await t.tracker.createTicket("web", { title: "Export to CSV" }, "andy");
  const read = async () => {
    const res = await t.call(REVIEW);
    return { status: res.status, body: (await res.json()) as { review: IdeaReview | null } };
  };
  const review = async () => {
    const res = await t.call(REVIEW, { method: "POST" });
    return { status: res.status, body: (await res.json()) as IdeaReview };
  };
  return { ...t, model, idea, read, review };
}

describe("ideas review", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenNoReviewYet_WhenRead_ThenNull", async () => {
    const s = await setup();
    expect(await s.read()).toEqual({ status: 200, body: { review: null } });
  });

  it("GivenChatOn_WhenAndyAsksForAReview_ThenOneTurnRecommendsAndNothingMoves", async () => {
    const s = await setup();
    const res = await s.review();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "done",
      by: "owner",
      summary: "One idea already shipped.",
      ideaCount: 1,
      recommendations: [
        { ticketId: s.idea.id, key: "WEB-1", move: "drop", reason: "Shipped in WEB-2." },
      ],
    });
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "recommend_ideas" } });
    expect(sent.messages[0]!.content).toContain("<ideas>\n- WEB-1: Export to CSV");
    expect((await s.read()).body.review).toEqual(res.body);
    // Recommends only: the idea is still an idea.
    expect(await s.tracker.getTicket("web", s.idea.id)).toMatchObject({
      stage: "backlog",
      upNextRank: null,
    });
  });

  it("GivenChatOff_WhenAndyAsksForAReview_ThenItFailsSayingWhyAndNoTurnRuns", async () => {
    const s = await setup({ on: false });
    const res = await s.review();
    expect(res).toMatchObject({ status: 200, body: { status: "failed", recommendations: [] } });
    expect(res.body.failure).toMatch(/^Chat is off/);
    expect(s.model.calls).toEqual([]);
  });
});
