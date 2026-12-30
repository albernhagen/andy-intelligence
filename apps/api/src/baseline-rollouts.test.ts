import {
  InMemoryCatchUpLedger,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type BaselineRollouts,
  type CatchUpEntry,
  type ProjectBaselineStatus,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { BaselineRolloutsReader, ROLLOUT_PROJECTS_MAX } from "./baseline-rollouts";
import { CATCH_UP_PATH } from "./catch-ups";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-1057: platform files rollouts, one row per platform change across the managed projects the
 * caller can read (`GET /api/baseline/rollouts`, MCP `baseline_status` without a project).
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const AI = "albernhagen/andy-intelligence";
const MEDI = "albernhagen/medi";
const HIDDEN = "albernhagen/hidden";

const ENTRY: CatchUpEntry = {
  id: "vitest-isolate-false",
  title: "Share one module graph per vitest worker",
  source: "AI-513",
  body: "Set isolate: false.",
  acceptanceCriteria: ["vitest runs with isolate: false"],
  appliesIf: [{ path: "vitest.config.ts" }],
  doneIf: [{ path: "vitest.config.ts", contains: "isolate: false" }],
};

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
    [AI, MEDI, HIDDEN].map((fullName) => ({
      fullName,
      defaultBranch: "main",
      private: false,
      url: `https://github.com/${fullName}`,
    })),
  );
  host.repoFiles.set(AI, new Map([[CATCH_UP_PATH, JSON.stringify({ entries: [ENTRY] })]]));
  host.repoFiles.set(MEDI, new Map([["vitest.config.ts", "export default {}"]]));
  host.repoFiles.set(HIDDEN, new Map([["vitest.config.ts", "export default {}"]]));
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
  const read = vi.fn((_actor: string, projectId: string) =>
    Promise.resolve(projectId !== "hidden"),
  );
  const app = createApp({
    projectAccess: { canRead: (actor, id) => read(actor, id) },
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    catchUps: new InMemoryCatchUpLedger(),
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
  await tracker.createProject({ name: "Hidden", key: "HIDDEN", repos: [HIDDEN] });
  return { app, grants, tracker };
}

const auth = { authorization: "Bearer andy" };

describe("platform files rollouts (AI-1057)", () => {
  it("GivenManagedProjects_WhenRolloutsAreRead_ThenOneRolloutPerChangeListsReadableProjectsAndMcpReturnsTheSame", async () => {
    const { app, grants, tracker } = await setup();
    const res = await app.request("/api/baseline/rollouts", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BaselineRollouts;
    expect(body.connected).toBe(true);
    expect(body.rollouts.map((r) => r.kind)).toEqual(["version", "manual_update"]);
    for (const r of body.rollouts) {
      // The source project has no managed repo; the hidden one is neither listed nor counted.
      expect(r.projects.map((p) => p.projectId)).toEqual(["medi"]);
      expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBe(1);
    }
    expect(body.rollouts[1]?.projects[0]).toMatchObject({
      state: "in_progress",
      ticketKey: "MEDI-1",
    });
    // The hidden project was never read: no manual update ticket opened there.
    expect(await tracker.listTickets("hidden")).toEqual([]);

    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const mcp = (await call("baseline_status", {})).data as BaselineRollouts;
    expect(mcp).toEqual(body);
  });

  it("GivenAProjectsRepoCannotBeRead_WhenRolloutsAreRead_ThenItIsNotCheckedWithTheReason", async () => {
    const { app } = await setup();
    // The source has no platform files manifest here, so Medi's repo read fails.
    const body = (await (
      await app.request("/api/baseline/rollouts", { headers: auth })
    ).json()) as BaselineRollouts;
    const [medi] = body.rollouts[0]?.projects ?? [];
    expect(medi?.state).toBe("not_checked");
    expect(medi?.note).toMatch(/^albernhagen\/medi: couldn't read it: /);
  });
});

describe("BaselineRolloutsReader", () => {
  const status = (repo: string): ProjectBaselineStatus => ({
    connected: true,
    repos: [{ repo, state: "error", error: "boom" }],
    cli: "",
    catchUps: [],
    catchUpError: null,
    settingsTicket: null,
  });

  it("GivenMoreProjectsThanTheCap_WhenRead_ThenTheRestAreNotCheckedAndNeverRead", async () => {
    const tracker = new InMemoryWorkTracker();
    const total = ROLLOUT_PROJECTS_MAX + 2;
    for (let i = 0; i < total; i++)
      await tracker.createProject({ name: `P${i}`, key: `P${i}`, repos: [`a/p${i}`] });
    const read = vi.fn((id: string) => Promise.resolve(status(`a/${id}`)));
    const out = await new BaselineRolloutsReader(tracker, { read }, AI).read(() =>
      Promise.resolve(true),
    );
    expect(read).toHaveBeenCalledTimes(ROLLOUT_PROJECTS_MAX);
    const projects = out.rollouts[0]?.projects ?? [];
    expect(projects).toHaveLength(total);
    expect(projects.at(-1)).toMatchObject({
      state: "not_checked",
      note: `only the first ${ROLLOUT_PROJECTS_MAX} managed projects are checked`,
    });
  });

  it("GivenAProjectTheCallerCannotRead_WhenRead_ThenItIsNeverReadListedOrCounted", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Open", key: "OPEN", repos: ["a/open"] });
    await tracker.createProject({ name: "Shut", key: "SHUT", repos: ["a/shut"] });
    const read = vi.fn((id: string) => Promise.resolve(status(`a/${id}`)));
    const out = await new BaselineRolloutsReader(tracker, { read }, AI).read((id) =>
      Promise.resolve(id === "open"),
    );
    expect(read.mock.calls.map(([id]) => id)).toEqual(["open"]);
    expect(out.rollouts[0]?.projects.map((p) => p.projectId)).toEqual(["open"]);
    expect(out.rollouts[0]?.counts.not_checked).toBe(1);
  });

  it("GivenAProjectReadThrows_WhenRead_ThenItIsNotCheckedWithTheError", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Open", key: "OPEN", repos: ["a/open"] });
    const out = await new BaselineRolloutsReader(
      tracker,
      { read: () => Promise.reject(new Error("rate limited")) },
      AI,
    ).read(() => Promise.resolve(true));
    expect(out.rollouts[0]?.projects[0]).toMatchObject({
      state: "not_checked",
      note: "couldn't read it: rate limited",
    });
  });
});
