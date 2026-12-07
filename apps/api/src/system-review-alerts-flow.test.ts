import {
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemorySystemReviewStore,
} from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";

/**
 * AI-591: review rows in Needs-you over REST and MCP (ADR-0148 parity): the inbox, the counts and
 * Run now, in-process.
 */

const PUBLIC_URL = "http://localhost";
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

async function setup(projectAccess?: ProjectAccess) {
  const grants = new InMemoryOAuthGrantStore();
  const systemReviews = new InMemorySystemReviewStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones: new InMemoryMilestoneStore(),
      milestoneReviews: new InMemoryMilestoneReviewStore(),
      systemReviews,
      ...(projectAccess ? { projectAccess } : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { runsAtOnce: 4 });
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async (path: string, method?: "POST") => {
    const res = await t.call(path, method ? { method } : {});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, mcp, rest, project, systemReviews };
}

describe("review rows in Needs-you over REST and MCP (AI-591)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAStaleSecurityReview_WhenTheInboxIsRead_ThenBothSidesListTheRowAndCountIt", async () => {
    const { mcp, rest, project, systemReviews } = await setup();
    await systemReviews.put(
      systemReviewRun({ projectId: project.id, ranAt: daysAgo(20), findings: [] }),
    );

    const inbox = await rest("/api/needs-you");
    expect(inbox.status).toBe(200);
    expect(inbox.json.systemReviewAlerts).toEqual([
      expect.objectContaining({
        id: `review:${project.id}:security:stale`,
        kind: "stale",
        href: `/p/${project.id}/reviews#review-security`,
      }),
    ]);
    const listed = await mcp("list_needs_me");
    expect(listed.data.systemReviewAlerts).toEqual(inbox.json.systemReviewAlerts);
    expect(listed.data.counts).toMatchObject({ reviews: 1 });
    expect(listed.data.counts.byProject[project.id]).toBeGreaterThanOrEqual(1);
    const status = await mcp("status");
    expect(status.data.needsYou).toMatchObject({ reviews: 1 });
  });

  it("GivenAWeeklyType_WhenRunNowOverRestThenMcp_ThenItStartsOnceAndTheSecondIsRefused", async () => {
    const { mcp, rest, project } = await setup();

    const started = await rest(
      `/api/projects/${project.id}/system-reviews/architecture/run`,
      "POST",
    );
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({ outcome: "started" });

    const again = await mcp("run_system_review", { project: "TRL", type: "architecture" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("already running");

    const page = await rest(`/api/projects/${project.id}/system-reviews`);
    const arch = page.json.types.find((x: { type: string }) => x.type === "architecture");
    expect(arch.runNow).toBe(true);
    expect(page.json.types.find((x: { type: string }) => x.type === "security").runNow).toBe(false);
  });

  it("GivenACallerWhoCantReadTheProject_WhenTheInboxIsRead_ThenItsRowsAndRunNowAreHidden", async () => {
    const access: ProjectAccess = { canRead: () => Promise.resolve(false) };
    const { mcp, rest, project, systemReviews } = await setup(access);
    await systemReviews.put(
      systemReviewRun({ projectId: project.id, ranAt: daysAgo(20), findings: [] }),
    );

    expect((await rest("/api/needs-you")).json.systemReviewAlerts).toEqual([]);
    const listed = await mcp("list_needs_me");
    expect(listed.data.systemReviewAlerts).toEqual([]);
    expect(listed.data.counts.reviews).toBe(0);
    const runNow = await mcp("run_system_review", { project: "TRL", type: "architecture" });
    expect(runNow).toMatchObject({ isError: true, text: expect.stringMatching(/not found/) });
    const viaRest = await rest(
      `/api/projects/${project.id}/system-reviews/architecture/run`,
      "POST",
    );
    expect(viaRest.status).toBe(404);
  });

  it("GivenSecurity_WhenRunNowIsAsked_ThenTheRouteRejectsTheType", async () => {
    const { rest, project } = await setup();

    const res = await rest(`/api/projects/${project.id}/system-reviews/security/run`, "POST");
    expect(res.status).toBe(400);
  });
});
