import {
  InMemoryDeploymentStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type DashboardWeek,
  type ScorerPassRates,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/** AI-295: Parity: dashboards and DORA metrics over MCP. `dashboard` returns what the routes do. */

const PUBLIC_URL = "https://control-plane.example.run.app";
const NOW = new Date("2026-11-19T12:00:00.000Z");
const verifier: TokenVerifier = {
  async verify(token) {
    if (token === "andy") return { uid: "andy", email: "andy@example.com", emailVerified: true };
    throw new Error("bad token");
  },
};
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

async function setup(canRead: (projectId: string) => boolean = () => true) {
  const tracker = new InMemoryWorkTracker();
  const deployments = new InMemoryDeploymentStore();
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await tracker.createProject({ name: "Ops", key: "OPS" });
  for (const title of ["Board", "Inbox"]) {
    await tracker.createTicket("ai", { type: "feature", title, size: "S" }, "andy");
  }
  await tracker.createTicket("ops", { type: "chore", title: "Backups" }, "andy");
  for (const days of [2, 9]) {
    await deployments.record({
      projectId: "ai",
      environment: "prod",
      imageDigest: `sha256:${"a".repeat(64)}`,
      gitSha: "b".repeat(40),
      kind: "deploy",
      status: "succeeded",
      startedAt: daysAgo(days),
      finishedAt: daysAgo(days),
      actor: "system",
    });
  }
  // AI-1258: one graded agent task per project, each with a failed grade.
  const runs = new InMemoryRunStore();
  for (const projectId of ["ai", "ops"]) {
    const r = await runs.create({
      projectId,
      ticketId: null,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    });
    const grade = { label: "weak", score: 0.4, passMark: 0.7, passed: false, reasoning: "" };
    await runs.update(
      r.id,
      {
        status: "succeeded",
        endedAt: daysAgo(1),
        scorerGrades: [{ ...grade, scorer: "efficiency" }],
      },
      ["queued"],
    );
  }
  const grants = new InMemoryOAuthGrantStore();
  const app = createApp({
    projectAccess: { canRead: (_actor, id) => Promise.resolve(canRead(id)) },
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    deployments,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  const get = async (path: string) => {
    const res = await app.request(path, { headers: { authorization: "Bearer andy" } });
    return { status: res.status, body: await res.json() };
  };
  const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  return { get, call };
}

describe("dashboard parity (AI-295)", () => {
  beforeEach(() => {
    // Only Date is faked, so both sides compute the same week windows; timers still run.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("GivenNoProject_WhenReadOverRestAndMcp_ThenBothReturnTheAllProjectsDashboard", async () => {
    const { get, call } = await setup();
    const rest = await get("/api/dashboard?weeks=4");
    expect(rest.status).toBe(200);
    const tool = await call("dashboard", { weeks: 4 });
    expect(tool.isError).toBe(false);
    expect(tool.data).toEqual(rest.body);
    expect(tool.data).not.toHaveProperty("factory");
    // AI-1542: the brief's first goal measure stays, among the weekly outcomes.
    const weeks = (tool.data as { weeks: DashboardWeek[] }).weeks;
    expect(weeks[0]?.outcomes).toHaveProperty("needsYouPerDone");
  });

  it("GivenAProject_WhenReadOverMcp_ThenItIsTheProjectDashboardAndDoraRoutesTogether", async () => {
    const { get, call } = await setup();
    const dashboard = await get("/api/projects/ai/dashboard");
    const dora = await get("/api/projects/ai/dora");
    expect(dashboard.status).toBe(200);
    expect(dora.status).toBe(200);
    const tool = await call("dashboard", { project: "ai" });
    expect(tool.data).toEqual({ dashboard: dashboard.body, dora: dora.body });
    // AI-1542: the factory trend is gone from both.
    expect(dashboard.body).not.toHaveProperty("factory");
  });

  it("GivenAProjectTheCallerMayNotRead_WhenReadWithoutAProject_ThenBothSidesLeaveItOut", async () => {
    const { get, call } = await setup((id) => id !== "ops");
    const rest = (await get("/api/dashboard")).body as { projects: { key: string }[] };
    expect(rest.projects.map((p) => p.key)).toEqual(["AI"]);
    expect((await call("dashboard", {})).data).toEqual(rest);
  });

  it("GivenGradedTasksAndAProjectTheCallerMayNotRead_WhenPassRatesAreRead_ThenRestAndMcpMatchWithoutIt", async () => {
    const { get, call } = await setup((id) => id !== "ops");
    const rest = (await get("/api/dashboard?weeks=2")).body as { scorers: ScorerPassRates };
    expect(rest.scorers.failed.map((f) => f.projectId)).toEqual(["ai"]);
    expect(rest.scorers.failedTotal).toBe(1);
    expect(rest.scorers.rates[0]!.weeks.at(-1)).toEqual({
      graded: 1,
      passed: 0,
      rate: 0,
      read: true,
    });
    expect(((await call("dashboard", { weeks: 2 })).data as typeof rest).scorers).toEqual(
      rest.scorers,
    );

    const own = (await get("/api/projects/ai/dashboard?weeks=2")).body as typeof rest;
    const tool = (await call("dashboard", { project: "ai", weeks: 2 })).data as {
      dashboard: typeof rest;
    };
    expect(tool.dashboard.scorers).toEqual(own.scorers);
    expect(own.scorers).toEqual(rest.scorers);
  });

  it("GivenAnUnknownProjectOrTooManyWeeks_WhenRead_ThenBothSidesRefuse", async () => {
    const { get, call } = await setup();
    expect((await get("/api/projects/zz/dashboard")).status).toBe(404);
    const missing = await call("dashboard", { project: "ZZ" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not found");

    expect((await get("/api/dashboard?weeks=999")).status).toBe(400);
    expect((await call("dashboard", { weeks: 999 })).isError).toBe(true);
  });
});
