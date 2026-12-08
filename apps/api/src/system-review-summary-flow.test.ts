import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  InMemorySystemReviewStore,
  InMemorySystemReviewSummaryStore,
  InMemoryWatchdogQueue,
  type WeeklyReviewType,
} from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { weekOf } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-593: the weekly summary end to end, in-process: the weekly pass delivery writes it through
 * the chat gateway (fake model, real spend ledger and routing), then REST and MCP read it alike.
 */

const PUBLIC_URL = "http://localhost";

const output = {
  health: "watch",
  headline: "One high architecture finding is open.",
  overview: "Architecture has **one high** finding; design and product pass.",
  changed: ["First summary."],
  risks: [{ ref: "F1", why: "The SDK leaks into routes." }],
  nextTickets: [{ title: "Move SDK calls into the store", why: "Closes it." }],
};

async function setup(opts: { chatOn?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  if (opts.chatOn ?? true) {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
        },
      },
      null,
    );
  }
  const model = new InMemoryChatModel({
    chunks: [],
    usage: {
      inputTokens: 2_000,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      fetches: 0,
    },
    toolInput: output,
  });
  const systemReviews = new InMemorySystemReviewStore();
  const summaries = new InMemorySystemReviewSummaryStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones: new InMemoryMilestoneStore(),
      milestoneReviews: new InMemoryMilestoneReviewStore(),
      systemReviews,
      systemReviewSummaries: summaries,
      spendLedger: new InMemorySpendLedger(),
      chatModel: model,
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
  // Not project AI: its Claude API provider is always on (AI-435).
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  const week = weekOf(new Date());
  const ranAt = new Date().toISOString();
  for (const type of ["architecture", "design", "product"] as WeeklyReviewType[]) {
    const high = type === "architecture";
    await systemReviews.put(
      systemReviewRun({
        id: `weekly-${type}-${week}`,
        projectId: project.id,
        type,
        ranAt,
        verdict: high ? "concerns" : "pass",
        summary: `The ${type} review.`,
        source: { kind: "weekly_review", week, runId: `r-${type}` },
        coverage: [],
        severityCounts: { critical: 0, high: high ? 1 : 0, medium: 0, low: 0 },
        findings: high
          ? [
              {
                id: "architecture-1",
                severity: "high",
                title: "Firestore SDK in a route",
                evidence: "",
                status: "open",
                ticketKey: null,
                reason: null,
              },
            ]
          : [],
        findingsTotal: high ? 1 : 0,
        sourceVersion: ranAt,
        recordedAt: ranAt,
      }),
    );
  }
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const pass = () => t.call("/system-reviews/weekly-pass", { method: "POST" }, "invoker");
  return { t, mcp, pass, project, week, summaries, model };
}

describe("weekly summary (AI-593)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenTheWeeksReviewsLanded_WhenThePassArrives_ThenTheSummaryIsWrittenAndReadOverRestAndMcp", async () => {
    const { t, mcp, pass, project, week } = await setup();

    const res = await pass();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summaries: unknown[] };
    expect(body.summaries).toEqual([{ projectId: project.id, outcome: "written" }]);

    const page = (await (await t.call(`/api/projects/${project.id}/system-reviews`)).json()) as {
      summaries: { week: string; health: string; risks: { href: string }[]; runId: string }[];
    };
    expect(page.summaries).toHaveLength(1);
    expect(page.summaries[0]).toMatchObject({ week, health: "watch" });
    expect(page.summaries[0]?.risks.map((r) => r.href)).toEqual([
      `/p/${project.id}/reviews#finding-architecture-architecture-1`,
    ]);
    // The turn ran as a run on the summary-chat step, behind the spend gate.
    const run = await t.runs.get(page.summaries[0]!.runId);
    expect(run).toMatchObject({ step: "summary-chat", status: "succeeded" });

    const read = await mcp("system_reviews", { project: "TRL" });
    expect(read.data.summaries).toEqual(page.summaries);

    // The next pass the same week writes nothing more.
    const again = (await (await pass()).json()) as { summaries: { outcome: string }[] };
    expect(again.summaries).toEqual([expect.objectContaining({ outcome: "not_due" })]);
  });

  it("GivenChatOff_WhenThePassArrives_ThenNoSummaryAndThePageSaysNone", async () => {
    const { t, pass, project, summaries, week } = await setup({ chatOn: false });
    const body = (await (await pass()).json()) as { summaries: { outcome: string }[] };
    expect(body.summaries).toEqual([expect.objectContaining({ outcome: "off" })]);
    expect(await summaries.get(project.id, week)).toBeNull();
    const page = (await (await t.call(`/api/projects/${project.id}/system-reviews`)).json()) as {
      summaries: unknown[];
    };
    expect(page.summaries).toEqual([]);
  });
});
