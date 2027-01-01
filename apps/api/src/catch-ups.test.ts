import {
  InMemoryCatchUpLedger,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CatchUpEntry,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { sign } from "@octokit/webhooks-methods";
import { createApp } from "./app";
import { CATCH_UP_PATH, CodeHostCatchUpSource } from "./catch-ups";
import { WEBHOOK_PATH } from "./github/webhooks";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-522: platform manual updates, listed on the Baseline read (web and MCP `baseline_status`), opened
 * on their own by default or by hand (`POST /api/projects/{id}/catch-ups`, MCP `start_catch_up`),
 * and swept when the baseline source's main moves.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const AI = "albernhagen/andy-intelligence";
const MEDI = "albernhagen/medi";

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
    [AI, MEDI].map((fullName) => ({
      fullName,
      defaultBranch: "main",
      private: false,
      url: `https://github.com/${fullName}`,
    })),
  );
  host.repoFiles.set(AI, new Map([[CATCH_UP_PATH, JSON.stringify({ entries: [ENTRY] })]]));
  host.repoFiles.set(MEDI, new Map([["vitest.config.ts", "export default {}"]]));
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
  return { app, grants, host, tracker };
}

type View = { id: string; status: string; ticketKey: string | null; canStart: boolean };
const auth = { authorization: "Bearer andy", "content-type": "application/json" };

async function catchUps(app: Awaited<ReturnType<typeof setup>>["app"], project: string) {
  const res = await app.request(`/api/projects/${project}/baseline`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { catchUps: View[] }).catchUps;
}

describe("platform manual updates (AI-522)", () => {
  it("GivenAutoCatchUpOn_WhenBaselineIsRead_ThenItsTicketOpensAndMcpShowsTheSame", async () => {
    const { app, grants, tracker } = await setup();
    const [v] = await catchUps(app, "medi");
    expect(v).toMatchObject({ status: "ticketed", ticketKey: "MEDI-1", canStart: false });
    const [t] = await tracker.listTickets("medi");
    expect(t?.title).toBe("Manual update: Share one module graph per vitest worker");
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const mcp = (await call("baseline_status", { project: "MEDI" })).data.catchUps as View[];
    expect(mcp[0]).toMatchObject({ ticketKey: "MEDI-1" });
    // Already open: neither surface opens a second one.
    const web = await app.request("/api/projects/medi/catch-ups", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ entryId: ENTRY.id }),
    });
    expect(web.status).toBe(422);
    expect((await call("start_catch_up", { project: "MEDI", catchUp: ENTRY.id })).isError).toBe(
      true,
    );
    expect(await tracker.listTickets("medi")).toHaveLength(1);
    // The source's own project lists none.
    expect(await catchUps(app, "ai")).toEqual([]);
  });

  it("GivenNoProject_WhenBaselineStatusIsCalled_ThenItIsRefusedSayingAProjectIsNeeded", async () => {
    const { app, grants, tracker } = await setup();
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    const res = await call("baseline_status", {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain("a project is needed");
    // Nothing was read, so no due manual update ticket opened.
    expect(await tracker.listTickets("medi")).toEqual([]);
  });

  it("GivenAutoCatchUpTurnedOffOverMcp_WhenStartIsClicked_ThenOneTicketOpensByHand", async () => {
    const { app, grants, tracker } = await setup();
    const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    expect(
      (await call("set_setting", { project: "MEDI", setting: "autoCatchUp", value: false })).data,
    ).toEqual({
      project: "MEDI",
      autoCatchUp: false,
    });
    expect((await catchUps(app, "medi"))[0]).toMatchObject({ status: "pending", canStart: true });
    const res = await app.request("/api/projects/medi/catch-ups", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ entryId: ENTRY.id }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ ticketKey: "MEDI-1", status: "ticketed" });
    expect(await tracker.listTickets("medi")).toHaveLength(1);
  });

  it("GivenTheRepoAlreadyHasIt_WhenRead_ThenDoneAndStartRefused", async () => {
    const { app, host, tracker } = await setup();
    host.repoFiles.set(MEDI, new Map([["vitest.config.ts", "test: { isolate: false }"]]));
    expect((await catchUps(app, "medi"))[0]).toMatchObject({ status: "done", canStart: false });
    const res = await app.request("/api/projects/medi/catch-ups", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ entryId: ENTRY.id }),
    });
    expect(res.status).toBe(409);
    expect(await tracker.listTickets("medi")).toHaveLength(0);
  });

  it("GivenAnUnknownEntry_WhenStarted_ThenNotFound", async () => {
    const { app } = await setup();
    const res = await app.request("/api/projects/medi/catch-ups", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ entryId: "nope" }),
    });
    expect(res.status).toBe(404);
  });

  it("GivenTheSourcesMainMoves_WhenNoOneReadsBaseline_ThenManagedProjectsGetTheirTickets", async () => {
    const { app, tracker } = await setup();
    const payload = JSON.stringify({
      ref: "refs/heads/main",
      after: "a".repeat(40),
      repository: { full_name: AI, default_branch: "main" },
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
      "Manual update: Share one module graph per vitest worker",
    ]);
    expect(await tracker.listTickets("ai")).toHaveLength(0);
  });
});

describe("CodeHostCatchUpSource", () => {
  const make = () => {
    const host = new InMemoryCodeHost([
      { fullName: AI, defaultBranch: "main", private: false, url: "https://github.com/a" },
      { fullName: MEDI, defaultBranch: "main", private: false, url: "https://github.com/m" },
    ]);
    let clock = 0;
    const source = new CodeHostCatchUpSource(host, AI, "main", () => new Date(clock));
    return { host, source, tick: (ms: number) => (clock += ms) };
  };

  it("GivenNoManifest_WhenRead_ThenNull", async () => {
    const { host, source } = make();
    host.repoFiles.set(AI, new Map());
    expect(await source.manifest()).toBeNull();
  });

  it("GivenAnInvalidManifest_WhenRead_ThenThrows", async () => {
    const { host, source } = make();
    host.repoFiles.set(AI, new Map([[CATCH_UP_PATH, JSON.stringify({ entries: [{ id: "X" }] })]]));
    await expect(source.manifest()).rejects.toThrow();
  });

  it("GivenAFile_WhenChecked_ThenContainsMattersAndReadsAreCached", async () => {
    const { host, source, tick } = make();
    host.repoFiles.set(MEDI, new Map([["a.ts", "isolate: false"]]));
    expect(await source.holds(MEDI, { path: "a.ts" })).toBe(true);
    expect(await source.holds(MEDI, { path: "a.ts", contains: "isolate: false" })).toBe(true);
    expect(await source.holds(MEDI, { path: "a.ts", contains: "nope" })).toBe(false);
    expect(await source.holds(MEDI, { path: "b.ts" })).toBe(false);
    host.repoFiles.set(MEDI, new Map());
    expect(await source.holds(MEDI, { path: "a.ts" })).toBe(true);
    tick(5 * 60_000 + 1);
    expect(await source.holds(MEDI, { path: "a.ts" })).toBe(false);
  });

  it("GivenTheRepoIsForgotten_WhenCheckedInsideTheCacheWindow_ThenReadAfresh", async () => {
    const { host, source } = make();
    host.repoFiles.set(MEDI, new Map());
    expect(await source.holds(MEDI, { path: "vitest.config.ts" })).toBe(false);
    host.repoFiles.set(MEDI, new Map([["vitest.config.ts", "x"]]));
    expect(await source.holds(MEDI, { path: "vitest.config.ts" })).toBe(false);
    source.forget(MEDI);
    expect(await source.holds(MEDI, { path: "vitest.config.ts" })).toBe(true);
  });

  it("GivenAnUninstalledRepo_WhenChecked_ThenThrows", async () => {
    const { source } = make();
    await expect(source.holds("someone/else", { path: "a.ts" })).rejects.toThrow(/isn't installed/);
  });
});
