import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-498: open high and critical dependency alerts on every project repo, in the web inbox
 * (`GET /api/needs-you`) and MCP `list_needs_me`, the same list in both.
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
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    github: {
      publicUrl: PUBLIC_URL,
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [AI] });
  // A managed project's repo is checked too.
  await tracker.createProject({ name: "Medi", key: "MEDI", repos: [MEDI] });
  return { app, grants, host };
}

describe("dependency alerts in Needs-you", () => {
  it("GivenAlertsOnAiAndAManagedRepo_WhenListed_ThenWebAndMcpListTheSameItems", async () => {
    const { app, grants, host } = await setup();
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
          cveId: "CVE-2026-1",
          summary: "Request smuggling",
          patchedVersion: "7.1.2",
        },
      ],
    });
    host.dependencyAlerts.set(AI, { status: "no_permission" });

    const web = (await (
      await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } })
    ).json()) as { dependencyAlerts: unknown };
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const mcp = (await call("list_needs_me")).data.dependencyAlerts;

    expect(web.dependencyAlerts).toEqual(mcp);
    expect(mcp).toMatchObject({
      alerts: [
        {
          projectId: "medi",
          repo: MEDI,
          number: 3,
          severity: "critical",
          headline: "Critical security alert on undici: Request smuggling",
          nextStep: expect.stringMatching(/security update PR.*7\.1\.2/),
        },
      ],
      // AI-514: one row per repo and package, with the bump that clears it.
      groups: [
        { projectId: "medi", repo: MEDI, packageName: "undici", count: 1, fixVersion: "7.1.2" },
      ],
      problems: [{ projectId: "ai", repo: AI, kind: "no_permission" }],
      truncated: false,
    });
    // AI-514: the alert row counts in the header's number, on MCP as on the web; AI-539: so does
    // the repo that couldn't be checked (its row has a next step too).
    expect((await call("list_needs_me")).data.counts).toMatchObject({ alerts: 2 });
    // One host read per repo, whichever surface asked first (ADR-0028: cached per TTL).
    expect(host.dependencyAlertReads.sort()).toEqual([AI, MEDI]);
  });
});
