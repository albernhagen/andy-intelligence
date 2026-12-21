import {
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Ticket,
} from "@andy/contracts";
import { TicketService } from "@andy/domain";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { parseAllowList, type TokenVerifier } from "../auth";
import { ClientMetadataResolver } from "./client-metadata";
import { hashToken, newToken } from "./tokens";
import { ownerOnlyAccess } from "../project-access";

/** AI-999: several Ideas to Up next at once, over MCP `set_up_next` and the batch REST route. */

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

async function withProject() {
  const tracker = new InMemoryWorkTracker();
  const grants = new InMemoryOAuthGrantStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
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
    return { isError: result.isError === true, text, data: result.structuredContent };
  };
  const rest = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: { authorization: "Bearer andy", "content-type": "application/json" },
    });
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  return { tracker, service: new TicketService(tracker), call, rest };
}

describe("set_up_next with tickets (AI-999)", () => {
  it("GivenSeveralIdeas_WhenMovedTogetherOverMcpAndRest_ThenEachEntersUpNextAndSkipsSayWhy", async () => {
    const ctx = await withProject();
    const [a, b, c, d] = [
      await ctx.service.create("ai", { title: "A" }, "andy"),
      await ctx.service.create("ai", { title: "B" }, "andy"),
      await ctx.service.create("ai", { title: "C" }, "andy"),
      await ctx.service.create("ai", { title: "D" }, "andy"),
    ];
    const viaMcp = await ctx.call("set_up_next", { tickets: [b.key, a.key, b.key], upNext: true });
    expect(viaMcp).toMatchObject({
      isError: false,
      data: { moved: [{ key: b.key }, { key: a.key }], skipped: [] },
    });

    // AI-999: the board's "Move to Up next" on selected Ideas.
    const res = await ctx.rest("/api/projects/ai/up-next", {
      method: "POST",
      body: JSON.stringify({ ticketIds: [a.id, c.id, d.id] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { moved: Ticket[]; skipped: unknown[] };
    expect(body.moved.map((t) => t.key)).toEqual([c.key, d.key]);
    expect(body.skipped).toEqual([{ ticketId: a.id, key: a.key, reason: "already_up_next" }]);
  });

  it("GivenAnUnknownKey_WhenMovedWithOthers_ThenItIsSkippedAsNotFoundAndTheRestMove", async () => {
    const ctx = await withProject();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    expect(
      await ctx.call("set_up_next", { tickets: [a.key, "AI-9999"], upNext: true }),
    ).toMatchObject({
      isError: false,
      data: { moved: [{ key: a.key }], skipped: [{ key: "AI-9999", reason: "not_found" }] },
    });
    expect(await ctx.call("set_up_next", { tickets: ["AI-9998"], upNext: true })).toMatchObject({
      isError: false,
      data: { moved: [], skipped: [{ key: "AI-9998", reason: "not_found" }] },
    });
  });

  it("GivenTicketsWithUpNextFalseOrAlsoATicket_WhenCalled_ThenAToolError", async () => {
    const ctx = await withProject();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    expect(await ctx.call("set_up_next", { tickets: [a.key], upNext: false })).toMatchObject({
      isError: true,
    });
    expect(
      await ctx.call("set_up_next", { tickets: [a.key], ticket: a.key, upNext: true }),
    ).toMatchObject({ isError: true });
    expect(await ctx.call("set_up_next", { upNext: true })).toMatchObject({ isError: true });
    expect(await ctx.tracker.getTicket("ai", a.id)).toMatchObject({ upNextRank: null });
  });

  it("GivenMoreThanTheCap_WhenPostedOverRest_ThenA400", async () => {
    const ctx = await withProject();
    const ids = Array.from(
      { length: 51 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    const res = await ctx.rest("/api/projects/ai/up-next", {
      method: "POST",
      body: JSON.stringify({ ticketIds: ids }),
    });
    expect(res.status).toBe(400);
  });
});
