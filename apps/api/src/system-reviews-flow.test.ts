import {
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemorySystemReviewStore,
  MilestoneReviewOutput,
} from "@andy/contracts";
import { systemReviewRun } from "@andy/contracts/testing";
import { milestoneReviewRuns } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";

/**
 * AI-584: the Reviews page over REST and MCP, in-process (ADR-0148 parity): the same reads and the
 * same decisions. A milestone-review finding is decided through its milestone review; a security
 * finding on its run.
 */

const PUBLIC_URL = "http://localhost";

const output = MilestoneReviewOutput.parse({
  summary: "One gap.",
  architecture: {
    summary: "Two schedulers.",
    findings: [
      {
        title: "Two schedulers",
        severity: "medium",
        evidence: "apps/api/src/jobs.ts",
        suggestedTicket: { title: "One scheduler", body: "Merge them." },
        epicKey: null,
      },
    ],
  },
  security: { summary: "Fine.", findings: [] },
  product: { summary: "Fine.", findings: [] },
});

async function setup(projectAccess?: ProjectAccess) {
  const grants = new InMemoryOAuthGrantStore();
  const milestones = new InMemoryMilestoneStore();
  const reviews = new InMemoryMilestoneReviewStore();
  const systemReviews = new InMemorySystemReviewStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones,
      milestoneReviews: reviews,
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
  return { t, mcp, rest, project, reviews, systemReviews };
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

  it("GivenAMilestoneReviewFinding_WhenTicketedFromTheReviewsPage_ThenItsMilestoneReviewRecordsIt", async () => {
    const { rest, project, reviews, systemReviews } = await setup();
    await reviews.put(
      {
        projectId: project.id,
        milestoneId: "m1",
        status: "waiting",
        starts: 1,
        runId: "run1",
        auto: true,
        startedBy: "system",
        startedAt: "2026-12-01T00:00:00.000Z",
        error: null,
        output,
        outputRunId: "run1",
        decisions: {},
        doneBy: null,
        doneAt: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      null,
    );
    // As the app records a landed result (AI-583): one run per section.
    const review = (await reviews.get(project.id, "m1"))!;
    for (const run of milestoneReviewRuns({
      review,
      milestoneName: "M1: Log runs",
      firstRecorded: () => null,
      at: "2026-12-01T00:00:00.000Z",
    })) {
      await systemReviews.put(run);
    }
    const page = await rest(`/api/projects/${project.id}/system-reviews`);
    const arch = page.json.types.find((t: { type: string }) => t.type === "architecture");
    expect(arch.latest.findings).toEqual([
      expect.objectContaining({ id: "architecture-1", status: "open" }),
    ]);

    const decided = await rest(
      `/api/projects/${project.id}/system-reviews/${arch.latest.id}/findings/architecture-1/decision`,
      { decision: "ticket" },
    );
    expect(decided.status).toBe(200);
    expect(decided.json.ticket).toMatchObject({ title: "One scheduler" });
    expect(decided.json.run.findings[0]).toMatchObject({
      status: "ticketed",
      ticketKey: decided.json.ticket.key,
    });
    expect((await reviews.get(project.id, "m1"))?.decisions["architecture-1"]).toMatchObject({
      state: "ticketed",
      ticketKey: decided.json.ticket.key,
    });
  });
});
