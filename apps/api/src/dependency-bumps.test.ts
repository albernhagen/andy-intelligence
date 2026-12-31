import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryDependencyBumpLedger,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { flagForAndy } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { sign } from "@octokit/webhooks-methods";
import { createApp } from "./app";
import { WEBHOOK_PATH } from "./github/webhooks";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-518: each security alert group's bump ticket, started on its own by default, or by hand from
 * the web (`POST /api/projects/{id}/dependency-bumps`) and MCP `start_bump`, the same rules.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const AI = "albernhagen/andy-intelligence";
const MEDI = "albernhagen/medi";

const verifier: TokenVerifier = {
  async verify(token) {
    if (token === "andy") return { uid: "andy", email: "andy@example.com", emailVerified: true };
    throw new Error("bad token");
  },
};

async function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const tracker = new InMemoryWorkTracker();
  const grants = new InMemoryOAuthGrantStore();
  const host = new InMemoryCodeHost(
    [AI, MEDI].map((fullName) => ({
      fullName,
      defaultBranch: "main",
      private: false,
      url: `https://github.com/${fullName}`,
    })),
  );
  const connections = new InMemoryCodeHostConnectionStore();
  await connections.save({
    appId: "1",
    slug: "andy-intelligence",
    clientId: "Iv1",
    owner: "albernhagen",
    privateKey: "PEM",
    webhookSecret: "whs",
    connectedAt: "2026-11-03T00:00:00.000Z",
  });
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    dependencyBumps: new InMemoryDependencyBumpLedger(),
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    github: {
      publicUrl: PUBLIC_URL,
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [AI] });
  await tracker.createProject({ name: "Medi", key: "MEDI", repos: [MEDI] });
  await tracker.updateProject("medi", {
    buildEnabled: true,
    autoBuild: true,
    defaultWorker: "agent",
  });
  host.dependencyAlerts.set(MEDI.toLowerCase(), {
    status: "ok",
    complete: true,
    alerts: [
      {
        number: 3,
        url: `https://github.com/${MEDI}/security/dependabot/3`,
        severity: "critical",
        packageName: "undici",
        ecosystem: "npm",
        manifestPath: "pnpm-lock.yaml",
        advisoryId: "GHSA-aaaa-bbbb-cccc",
        cveId: null,
        summary: "Request smuggling",
        patchedVersion: "7.1.2",
      },
    ],
  });
  host.dependencyAlerts.set(AI.toLowerCase(), { status: "ok", complete: true, alerts: [] });
  return { app, grants, host, tracker };
}

type Group = {
  id: string;
  bump: { ticketKey: string; open: boolean } | null;
  canStartBump: boolean;
  bumpNote: string | null;
};
const auth = { authorization: "Bearer andy", "content-type": "application/json" };

async function groups(app: Awaited<ReturnType<typeof setup>>["app"]): Promise<Group[]> {
  const res = await app.request("/api/needs-you", { headers: auth });
  return ((await res.json()) as { dependencyAlerts: { groups: Group[] } }).dependencyAlerts.groups;
}

describe("security bumps (AI-518)", () => {
  it("GivenAutoBumpOn_WhenNeedsYouIsRead_ThenTheBumpTicketStartsAndTheRowGoesWhileItMoves", async () => {
    const { app, grants, tracker } = await setup();
    // AI-1460: the bump just started fixes it, so nothing is asked of Andy.
    expect(await groups(app)).toEqual([]);
    const [t] = await tracker.listTickets("medi");
    expect(t?.title).toBe("Bump undici to 7.1.2 (security)");
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const { dependencyAlerts, counts } = (await call("list_needs_me")).data;
    expect(dependencyAlerts).toMatchObject({ groups: [], alerts: [] });
    expect(counts.alerts).toBe(0);
    // Flagged, the bump needs him: its alert shows again.
    await flagForAndy(tracker, t!, "fix_cap", "Its fix tasks ran out.");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    const [g] = await groups(app).finally(() => vi.useRealTimers());
    expect(g).toMatchObject({ bump: { ticketKey: "MEDI-1", open: true }, canStartBump: false });
    // Already open: neither surface starts a second one.
    const web = await app.request("/api/projects/medi/dependency-bumps", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ groupId: g!.id }),
    });
    expect(web.status).toBe(422);
    expect((await call("start_bump", { project: "MEDI", group: g!.id })).isError).toBe(true);
    expect(await tracker.listTickets("medi")).toHaveLength(1);
  });

  // AI-539: status and What's next count the alert rows but are read-only: they start no bump.
  it("GivenAutoBumpOn_WhenStatusAndWhatsNextCount_ThenTheyCountTheRowAndStartNoBump", async () => {
    const { app, grants, tracker } = await setup();
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    expect((await call("status")).data.needsYou).toMatchObject({ alerts: 1, total: 1 });
    const next = await app.request("/api/projects/medi/next-actions", { headers: auth });
    const { actions } = (await next.json()) as { actions: { title: string }[] };
    expect(actions[0]?.title).toBe("Act on 1 item waiting on you");
    expect(await tracker.listTickets("medi")).toHaveLength(0);
  });

  it("GivenAutoBumpTurnedOffOverMcp_WhenStartBumpIsClicked_ThenOneTicketStartsByHand", async () => {
    const { app, grants, tracker } = await setup();
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    expect(
      (await call("set_setting", { project: "MEDI", setting: "autoBump", value: false })).data,
    ).toEqual({
      project: "MEDI",
      autoBump: false,
    });
    const [g] = await groups(app);
    expect(g).toMatchObject({ bump: null, canStartBump: true });
    expect(g!.bumpNote).toMatch(/Auto-bump is off/);
    const res = await app.request("/api/projects/medi/dependency-bumps", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ groupId: g!.id }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ ticketKey: "MEDI-1", startedBy: "manual" });
    expect(await tracker.listTickets("medi")).toHaveLength(1);
    expect(await groups(app)).toEqual([]);
  });

  it("GivenAnUnknownGroup_WhenStarted_ThenNotFound", async () => {
    const { app } = await setup();
    const res = await app.request("/api/projects/medi/dependency-bumps", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ groupId: "nope" }),
    });
    expect(res.status).toBe(404);
  });

  it("GivenMainMovesOnAManagedRepo_WhenNoOneReadsTheInbox_ThenItsBumpStartsAnyway", async () => {
    const { app, tracker } = await setup();
    const payload = JSON.stringify({
      ref: "refs/heads/main",
      after: "a".repeat(40),
      repository: { full_name: MEDI, default_branch: "main" },
    });
    const res = await app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": "d-1",
        "x-hub-signature-256": await sign("whs", payload),
      },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect((await tracker.listTickets("medi")).map((t) => t.title)).toEqual([
      "Bump undici to 7.1.2 (security)",
    ]);
  });
});
