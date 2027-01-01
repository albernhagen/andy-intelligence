import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  InMemorySystemReviewStore,
  InMemoryWatchdogQueue,
  LIVE_WEEKLY_REVIEW_TYPES,
  type SystemReviewRun,
} from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { weekOf } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller, mcpTools } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";
import { fullApp } from "./registry-snapshot";

/**
 * AI-584: the Reviews page over REST and MCP, in-process (ADR-0148 parity): the same reads and the
 * same decisions, every finding on its own run (a stored milestone-end review's too, AI-770).
 */

const PUBLIC_URL = "http://localhost";

async function setup(projectAccess?: ProjectAccess) {
  const grants = new InMemoryOAuthGrantStore();
  const milestones = new InMemoryMilestoneStore();
  const systemReviews = new InMemorySystemReviewStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones,
      systemReviews,
      ...(projectAccess ? { projectAccess } : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await milestones.create({
    id: "m1",
    projectId: project.id,
    name: "M1: Log runs",
    outcome: "Andy logs a run.",
    order: 0,
    status: "approved",
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  });
  const epic = await t.tracker.createTicket(
    project.id,
    { type: "epic", title: "Log runs", outcome: "Andy logs a run." },
    "andy",
  );
  await t.tracker.updateTicket(project.id, epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async (path: string, body?: unknown) => {
    const res = await t.call(
      path,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, mcp, rest, project, systemReviews };
}

describe("Reviews page over MCP and REST (AI-584)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenASecurityRun_WhenReadOnBothSides_ThenTheSameData_AndADismissOverMcpShowsOnRest", async () => {
    const { mcp, rest, project, systemReviews } = await setup();
    await systemReviews.put(systemReviewRun({ projectId: project.id }));

    const viaRest = await rest(`/api/projects/${project.id}/system-reviews`);
    expect(viaRest.status).toBe(200);
    const viaMcp = await mcp("system_reviews", { project: "TRL" });
    expect(viaMcp.data).toEqual(viaRest.json);
    const security = viaRest.json.types.find((t: { type: string }) => t.type === "security");
    expect(security.latest.id).toBe("security-o-r-7");
    // AI-1537: MCP `system_reviews` returns no trends.
    expect(security).not.toHaveProperty("trend");
    expect(security.start.href).toContain(`${REPO}/actions/workflows/system-security-review.yml`);

    const all = await rest("/api/system-reviews");
    expect(all.json).toEqual((await mcp("system_reviews", {})).data.projects);

    const dismissed = await mcp("decide_system_review_finding", {
      project: "TRL",
      run: "security-o-r-7",
      finding: "R1",
      decision: "dismiss",
      reason: "Accepted risk.",
    });
    expect(dismissed.data.run.findings[0]).toMatchObject({ status: "dismissed" });
    const again = await rest(
      `/api/projects/${project.id}/system-reviews/security-o-r-7/findings/R1/decision`,
      { decision: "ticket" },
    );
    expect(again.status).toBe(409);
    expect(again.json.error).toContain("already dismissed");
  });

  it("GivenASkippedWeek_WhenReadOverMcp_ThenItShowsWithItsReasonAndIsNotStale", async () => {
    const { mcp, project, systemReviews } = await setup();
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const week = (id: string, days: number, over: Partial<SystemReviewRun>) =>
      systemReviews.put(
        systemReviewRun({
          id,
          projectId: project.id,
          type: "architecture",
          ranAt: daysAgo(days),
          source: { kind: "weekly_review", week: "2026-11-30", runId: "r1" },
          ...over,
        }),
      );
    await week("weekly-architecture-1", 20, {});
    await week("weekly-architecture-2", 1, {
      verdict: "skipped",
      summary: "No changes this week.",
      source: { kind: "weekly_review", week: "2026-12-07", runId: null },
      findings: [],
    });

    const { data } = await mcp("system_reviews", { project: "TRL" });

    expect(data.types.find((t: { type: string }) => t.type === "architecture")).toMatchObject({
      latest: { id: "weekly-architecture-1" },
      stale: false,
      skipped: { week: "2026-12-07", reason: "No changes this week." },
    });
  });

  it("GivenAStoredMilestoneReview_WhenReadAndTicketedOverRestAndMcp_ThenBothSeeTheDecision", async () => {
    const { mcp, rest, project, systemReviews } = await setup();
    // A milestone-end review recorded before AI-770 folded it into the weekly reviews.
    await systemReviews.put(
      systemReviewRun({
        id: "milestone-m1-run1-architecture",
        projectId: project.id,
        type: "architecture",
        ranAt: "2026-12-01T00:00:00.000Z",
        source: {
          kind: "milestone_review",
          milestoneId: "m1",
          milestoneName: "M1: Log runs",
          reviewRunId: "run1",
        },
        findings: [
          {
            id: "architecture-1",
            severity: "medium",
            title: "Two schedulers",
            evidence: "apps/api/src/jobs.ts",
            status: "open",
            ticketKey: null,
            reason: null,
          },
        ],
        findingsTotal: 1,
      }),
    );
    const page = await rest(`/api/projects/${project.id}/system-reviews`);
    const arch = page.json.types.find((t: { type: string }) => t.type === "architecture");
    expect(arch.latest).toBeNull();
    expect(page.json.milestoneReviews.map((r: { id: string }) => r.id)).toEqual([
      "milestone-m1-run1-architecture",
    ]);

    const decided = await mcp("decide_system_review_finding", {
      project: "TRL",
      run: "milestone-m1-run1-architecture",
      finding: "architecture-1",
      decision: "ticket",
    });
    expect(decided.data.ticket).toMatchObject({ title: "Architecture review: Two schedulers" });
    const after = await rest(`/api/projects/${project.id}/system-reviews`);
    expect(after.json.milestoneReviews[0].findings[0]).toMatchObject({
      status: "ticketed",
      ticketKey: decided.data.ticket.key,
    });
  });
});

describe("weekly summary removed (AI-1536)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenChatOnAndEveryWeeklyReviewLanded_WhenThePassArrives_ThenNoSummaryStartsOrIsReturned", async () => {
    const grants = new InMemoryOAuthGrantStore();
    const routing = new InMemoryRoutingConfigStore();
    const claudeApi = { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true };
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: { ...DEFAULT_ROUTING.providers, "claude-api": claudeApi },
      },
      null,
    );
    const chatModel = new InMemoryChatModel();
    const systemReviews = new InMemorySystemReviewStore();
    const t = githubApp(
      {},
      {
        mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
        systemReviews,
        spendLedger: new InMemorySpendLedger(),
        chatModel,
        routing,
        watchdog: {
          queue: new InMemoryWatchdogQueue(),
          publicUrl: PUBLIC_URL,
          invokerEmail: "tasks-invoker@p.iam.gserviceaccount.com",
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    const week = weekOf(new Date());
    for (const type of LIVE_WEEKLY_REVIEW_TYPES) {
      await systemReviews.put(
        systemReviewRun({
          id: `weekly-${type}-${week}`,
          projectId: project.id,
          type,
          ranAt: new Date().toISOString(),
          source: { kind: "weekly_review", week, runId: `r-${type}` },
        }),
      );
    }

    const res = await t.call("/system-reviews/weekly-pass", { method: "POST" }, "invoker");

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("summaries");
    expect(chatModel.calls).toEqual([]);
    const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
    const one = (await mcp("system_reviews", { project: "TRL" })).data;
    expect(one.types.length).toBeGreaterThan(0);
    expect(one).not.toHaveProperty("summaries");
    const all = (await mcp("system_reviews", {})).data;
    expect(all.projects[0]).not.toHaveProperty("summaries");
  });

  it("GivenTheRoutingTools_WhenListed_ThenNoneSaysWeeklyReviewsHaveASummary", async () => {
    const { app, grants } = fullApp();

    const tools = await mcpTools(app, grants, `${PUBLIC_URL}/mcp`);

    for (const name of ["get_routing", "set_setting"]) {
      const description = tools.find((t) => t.name === name)?.description;
      expect(description).toContain("weekly-reviews (the weekly architecture");
      expect(description).not.toMatch(/reviews (and their summary|and summaries)/);
    }
  });

  it("GivenAStoredSummaryChatTask_WhenReadOverRest_ThenItStillReads", async () => {
    const { t, rest, project } = await setup();
    const run = await t.runs.create({
      projectId: project.id,
      ticketId: null,
      step: "summary-chat",
      route: { harness: "direct", provider: "claude-api", model: "claude-fable-5-2" },
      tier: "frontier",
      deadline: null,
      prompt: "x",
      maxTurns: 1,
    });
    await t.runs.update(run.id, { status: "succeeded" }, ["queued"]);

    const read = await rest(`/api/projects/${project.id}/runs/${run.id}`);

    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ step: "summary-chat", status: "succeeded" });
  });
});
