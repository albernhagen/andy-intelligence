import {
  InMemoryOAuthGrantStore,
  DEFAULT_ROUTING,
  InMemoryQuotaStore,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryStallStore,
  InMemoryWorkTracker,
  LADDER_STEPS,
  type QuotaReading,
} from "@andy/contracts";
import { flagForAndy, type MergeHold } from "@andy/domain";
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

  // AI-1460: one stuck PR in a project that keeps working isn't the project stopping.
  it("GivenAStuckPr_WhenRead_ThenOnlyAStoppedProjectShowsStalled", async () => {
    const at = "2026-12-30T10:00:00.000Z";
    const stall = (projectId: string) => ({
      projectId,
      ticketId: "t1",
      ticketKey: `${projectId.toUpperCase()}-1`,
      prNumber: 7,
      open: true,
      firstSeenAt: at,
      ladder: {
        stallSince: at,
        rungs: LADDER_STEPS.map((step) => ({ step, outcome: "failed", note: "No.", at })),
      },
    });
    const reads: string[] = [];
    const read = (moved: (id: string) => Promise<boolean>) =>
      new CriticalBlockersReader(tracker, null, null, undefined, {
        listOpen: async (id) => (id === "ai" ? [stall(id)] : []) as never,
        moved,
      }).readWithStatus(async () => true, []);
    const still = await read(async (id) => {
      reads.push(id);
      return true;
    });
    expect(still).toEqual({ rows: [], partial: false });
    // Only the project with a stuck PR pays for the extra reads.
    expect(reads).toEqual(["ai"]);
    const stopped = await read(async () => false);
    expect(stopped.rows.map((r) => r.id)).toEqual(["project_stalled:ai"]);
    const failed = await read(async () => Promise.reject(new Error("store down")));
    expect(failed).toEqual({ rows: [], partial: true });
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
    const routing = new InMemoryRoutingConfigStore();
    const grants = new InMemoryOAuthGrantStore();
    const app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      quota,
      routing,
      projectAccess: ownerOnlyAccess(),
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    });
    await tracker.createProject({ name: "AI", key: "AI" });
    await tracker.updateProject("ai", { buildEnabled: true });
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
    return { app, client, tracker, quota, routing };
  }

  const inboxBlockers = async (app: Awaited<ReturnType<typeof setUp>>["app"]) => {
    const res = await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } });
    const web = (await res.json()) as { criticalBlockers: { id: string }[] };
    return web.criticalBlockers.map((b) => b.id);
  };

  // AI-1497: "Blocking all work" only once every project that can start work is at its own level.
  it("GivenOneProjectUnderItsOwnPauseLevel_WhenTheInboxIsRead_ThenNoQuotaBlockerUntilItStops", async () => {
    const { app, tracker, quota, routing } = await setUp();
    await tracker.createProject({ name: "Low", key: "LOW" });
    await tracker.updateProject("low", { buildEnabled: true });
    const { providers, tiers, groups, sizeTiers } = structuredClone(DEFAULT_ROUTING);
    providers["claude-sub"] = { ...providers["claude-sub"], warnPct: 50, pausePct: 60 };
    await routing.put(
      { scope: "project", projectId: "low", providers, tiers, groups, sizeTiers },
      null,
    );
    // 65% holds LOW only (60%); AI keeps the default 80%. 85% holds both.
    await quota.save([{ ...paused(), usedPct: 65 }]);
    expect(await inboxBlockers(app)).toEqual([]);
    await quota.save([{ ...paused(), usedPct: 85 }]);
    expect(await inboxBlockers(app)).toEqual(["quota_paused"]);
  });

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

// AI-1066: one project row in place of the per-ticket rows the repair ladder couldn't settle.
describe("project stalled row over the API and MCP", () => {
  async function setUp() {
    const stalls = new InMemoryStallStore();
    const tracker = new InMemoryWorkTracker();
    const grants = new InMemoryOAuthGrantStore();
    const app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      projectAccess: ownerOnlyAccess(),
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      stalls,
    });
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    const ticket = await tracker.createTicket(
      project.id,
      { title: "Stuck PR", type: "feature" },
      "system",
    );
    await flagForAndy(tracker, ticket, "fix_cap", "Needs you: fix tasks ran out.");
    const now = new Date().toISOString();
    const found = {
      ticketId: ticket.id,
      ticketKey: ticket.key,
      stage: "ready_for_review" as const,
      prNumber: 7,
      idleSince: now,
      blocked: [],
    };
    await stalls.record(project.id, [found], [], now);
    await stalls.writeLadder(project.id, ticket.id, null, {
      stallSince: now,
      rungs: LADDER_STEPS.map((step) => ({
        step,
        outcome: "skipped" as const,
        note: "n",
        at: now,
      })),
    });
    return { app, stalls, project, ticket };
  }
  const read = async (app: Awaited<ReturnType<typeof setUp>>["app"]) => {
    const res = await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } });
    return (await res.json()) as {
      criticalBlockers: { id: string; covers?: string[] }[];
      tickets: { id: string }[];
    };
  };

  it("GivenALadderThatMovedNothing_WhenTheInboxIsRead_ThenOneProjectRowAndItsFixCapRowHidden", async () => {
    const { app, project, ticket } = await setUp();
    const web = await read(app);
    expect(web.criticalBlockers.map((b) => b.id)).toEqual([`project_stalled:${project.id}`]);
    expect(web.criticalBlockers[0]!.covers).toEqual([ticket.id]);
    expect(web.tickets).toEqual([]);
  });

  it("GivenWorkRestarted_WhenTheInboxIsRead_ThenTheRowClearsAndTheTicketRowShowsAgain", async () => {
    const { app, stalls, project, ticket } = await setUp();
    await stalls.record(project.id, [], [], new Date().toISOString());
    const web = await read(app);
    expect(web.criticalBlockers).toEqual([]);
    expect(web.tickets.map((t) => t.id)).toEqual([ticket.id]);
  });
});
