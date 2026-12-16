import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";

/** AI-916: the New dialog's sort end to end in-process: fake model, ledger and routing. */

const usage = {
  inputTokens: 500,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const SORT = "/api/projects/web/new/sort";
const epic = {
  kind: "epic",
  title: "Email weekly run totals",
  body: "",
  outcome: "Andy gets Monday's totals without opening the app.",
  reason: "A new email, its schedule and settings: several tickets.",
};

async function setup(opts: { on?: boolean } = {}) {
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel({ chunks: [], usage, toolInput: epic }, true);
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
  const sort = async (text: string) => {
    const res = await t.call(SORT, { method: "POST", body: JSON.stringify({ text }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { ...t, model, sort };
}

describe("new work sort", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOn_WhenAndyDescribesWork_ThenOneChatTurnSortsItAndNothingIsCreated", async () => {
    const s = await setup();
    const res = await s.sort("Email me weekly run totals every Monday");
    expect(res).toMatchObject({ status: 200, body: { ...epic, by: "claude" } });
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "sort_new_work" } });
    expect(sent.messages[0]!.content).toContain("<request>\nEmail me weekly run totals");
    const run = await s.runs.get(res.body.runId as string);
    expect(run).toMatchObject({ step: "chat", ticketId: null });
    expect(await s.tracker.listTickets("web")).toEqual([]);
  });

  it("GivenChatOff_WhenAndyDescribesWork_ThenItStartsAsATicketSayingWhy", async () => {
    const s = await setup({ on: false });
    const res = await s.sort("Fix the Safari export button");
    expect(res).toMatchObject({
      status: 200,
      body: { kind: "ticket", title: "Fix the Safari export button", by: "fallback" },
    });
    expect(res.body.reason).toMatch(/^Started as a ticket: chat is off/);
    expect(s.model.calls).toEqual([]);
  });

  it("GivenAnEmptyDescription_WhenSorted_ThenItIsRefused", async () => {
    const s = await setup();
    expect((await s.sort("   ")).status).toBe(400);
  });
});
