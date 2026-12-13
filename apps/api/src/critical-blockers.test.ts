import {
  InMemoryOAuthGrantStore,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type QuotaReading,
} from "@andy/contracts";
import type { MergeHold } from "@andy/domain";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { CriticalBlockersReader } from "./critical-blockers";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { hashToken, newToken } from "./mcp/tokens";
import { ownerOnlyAccess } from "./project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

const hold = (repo: string): MergeHold => ({
  repo,
  since: "2026-12-13T10:00:00.000Z",
  checks: ["ci"],
  waiting: 1,
  raised: true,
  sha: "abc1234",
});

const paused = (): QuotaReading => ({
  provider: "claude-sub",
  window: "weekly",
  usedPct: 90,
  resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
  source: "test",
  takenAt: new Date().toISOString(),
  confidence: "high",
});

// AI-901: blockers that stop all work, read once for the inbox, MCP, the digest and the email.
describe("critical blockers reader", () => {
  const projects = [
    { id: "ai", key: "AI", repos: ["acme/ai"] },
    { id: "ops", key: "OPS", repos: ["acme/ops"] },
  ];
  const tracker = { listProjects: async () => projects } as never;

  it("GivenHeldReposInTwoProjects_WhenReadByOneWhoReadsOne_ThenOnlyItsRow", async () => {
    const reader = new CriticalBlockersReader(
      tracker,
      { forRepos: async (repos) => repos.map(hold) },
      null,
    );
    const rows = await reader.read(async (id) => id === "ai", []);
    expect(rows.map((r) => r.id)).toEqual(["main_red:acme/ai"]);
    expect(rows[0]!.href).toBe("https://github.com/acme/ai/commit/abc1234");
  });

  it("GivenAFailedHoldRead_WhenRead_ThenOnlyThatProjectIsLeftOut", async () => {
    const reader = new CriticalBlockersReader(
      tracker,
      {
        forRepos: async (repos) => {
          if (repos.includes("acme/ops")) throw new Error("store down");
          return repos.map(hold);
        },
      },
      { status: async () => Promise.reject(new Error("quota down")) },
    );
    const rows = await reader.read(async () => true, []);
    expect(rows.map((r) => r.id)).toEqual(["main_red:acme/ai"]);
  });

  it("GivenNoReadableProject_WhenRead_ThenNothingIsReadAtAll", async () => {
    let asked = false;
    const reader = new CriticalBlockersReader(
      tracker,
      {
        forRepos: async () => {
          asked = true;
          return [];
        },
      },
      null,
    );
    expect(await reader.read(async () => false, [])).toEqual([]);
    expect(asked).toBe(false);
  });
});

describe("critical blockers over the API and MCP", () => {
  async function setUp() {
    const tracker = new InMemoryWorkTracker();
    const quota = new InMemoryQuotaStore();
    const grants = new InMemoryOAuthGrantStore();
    const app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      quota,
      projectAccess: ownerOnlyAccess(),
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    });
    await tracker.createProject({ name: "AI", key: "AI" });
    await quota.save([paused()]);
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
    return { app, client };
  }

  it("GivenQuotaAtPause_WhenTheInboxAndListNeedsMeAreRead_ThenBothPinTheSameBlocker", async () => {
    const { app, client } = await setUp();
    const res = await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } });
    const web = (await res.json()) as { criticalBlockers: { id: string }[] };
    expect(web.criticalBlockers.map((b) => b.id)).toEqual(["quota_paused"]);

    const tool = (await client.callTool({ name: "list_needs_me", arguments: {} })) as {
      structuredContent?: unknown;
      content: { text: string }[];
    };
    const mcp = JSON.parse(tool.content[0]!.text) as {
      criticalBlockers: unknown[];
      counts: { blockers: number; byGroup: { critical: number }; total: number };
    };
    expect(mcp.criticalBlockers).toEqual(web.criticalBlockers);
    expect(mcp.counts).toMatchObject({ blockers: 1, byGroup: { critical: 1 }, total: 1 });
  });
});
