import { InMemoryOAuthGrantStore, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { TicketService } from "@andy/domain";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { parseAllowList, type TokenVerifier } from "../auth";
import { ClientMetadataResolver } from "./client-metadata";
import { hashToken, newToken } from "./tokens";
import { ownerOnlyAccess } from "../project-access";

/** AI-1292: MCP `review_ideas` reads the latest review and reviews now. */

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
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  return { service: new TicketService(tracker), call };
}

describe("review_ideas (AI-1292)", () => {
  it("GivenNoReview_WhenRead_ThenNull", async () => {
    const ctx = await withProject();
    expect(await ctx.call("review_ideas", { project: "ai" })).toMatchObject({
      isError: false,
      data: { review: null },
    });
  });

  it("GivenNoChat_WhenRefreshed_ThenAFailedReviewSaysWhyAndIsStored", async () => {
    const ctx = await withProject();
    await ctx.service.create("ai", { title: "Export to CSV" }, "andy");
    const res = await ctx.call("review_ideas", { project: "AI", refresh: true });
    expect(res).toMatchObject({
      isError: false,
      data: { review: { status: "failed", by: "owner", ideaCount: 1 } },
    });
    expect(await ctx.call("review_ideas", { project: "AI" })).toMatchObject({
      data: { review: { status: "failed", failure: "Chat isn't set up here." } },
    });
  });
});
