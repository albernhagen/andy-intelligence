import {
  MilestoneReviewOutput,
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";

/**
 * AI-483: milestone end reviews over REST and MCP, in-process (ADR-0148 parity): the same service,
 * the same refusals. The last epic reaching Done starts the review through the app's own wiring.
 */

const PUBLIC_URL = "http://localhost";

const output = MilestoneReviewOutput.parse({
  summary: "The outcome holds; one gap.",
  architecture: { summary: "Fits.", findings: [] },
  security: {
    summary: "One unchecked input.",
    findings: [
      {
        title: "Unchecked input",
        severity: "high",
        evidence: "apps/web/src/log.tsx",
        suggestedTicket: { title: "Check the input", body: "Validate before saving." },
        epicKey: null,
      },
    ],
  },
  product: { summary: "Runs log end to end.", findings: [] },
});

async function setup(projectAccess?: ProjectAccess) {
  const grants = new InMemoryOAuthGrantStore();
  const milestones = new InMemoryMilestoneStore();
  const reviews = new InMemoryMilestoneReviewStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones,
      milestoneReviews: reviews,
      ...(projectAccess ? { projectAccess } : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { runsAtOnce: 4 });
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
  const story = await t.tracker.createTicket(
    project.id,
    { title: "Log form", parentId: epic.id },
    "andy",
  );
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const base = `/api/projects/${project.id}/milestones/m1/review`;
  const rest = async (path: string, body?: unknown) => {
    const res = await t.call(
      `${base}${path}`,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, mcp, rest, project, story, reviews };
}

describe("milestone reviews over MCP and REST (AI-483)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenTheLastStoryMovedToDone_WhenItFinishesTheMilestone_ThenAReviewStartsAndASecondIsRefusedOnBothSides", async () => {
    const { t, mcp, rest, project, story } = await setup();

    const moved = await t.call(`/api/projects/${project.id}/tickets/${story.id}/stage`, {
      method: "POST",
      body: JSON.stringify({ to: "done", force: true }),
    });
    expect(moved.status).toBe(200);

    const [run] = await t.runs.listActive(project.id);
    expect(run).toMatchObject({ step: "milestone-review", milestoneId: "m1", ticketId: null });
    const view = await mcp("milestone_review", { project: "TRL", milestone: "m1" });
    expect(view.data.review).toMatchObject({ status: "running", auto: true, starts: 1 });
    expect(view.data.startRefused).toBe("a review of this milestone is running");

    const viaRest = await rest("/agent-task", {});
    expect(viaRest.status).toBe(409);
    const viaMcp = await mcp("start_milestone_review", { project: "TRL", milestone: "m1" });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.text).toContain(viaRest.json.error);
  });

  it("GivenAReviewWithFindings_WhenDecidedOverRestAndMarkedDoneOverMcp_ThenNeedsYouFollows", async () => {
    const { t, mcp, rest, project, reviews } = await setup();
    const started = await rest("/agent-task", {});
    expect(started.status).toBe(201);
    const stored = (await reviews.get(project.id, "m1"))!;
    await reviews.put(
      { ...stored, status: "waiting", output, outputRunId: stored.runId },
      stored.updatedAt,
    );

    const inbox = await mcp("list_needs_me");
    expect(inbox.data.milestoneReviews).toEqual([
      expect.objectContaining({ milestoneId: "m1", open: 1, severe: 1 }),
    ]);
    expect(inbox.data.counts.decisions).toBe(1);
    const waiting = await t.call("/api/milestone-reviews/waiting");
    expect(await waiting.json()).toEqual(inbox.data.milestoneReviews);
    const open = await t.call(`/api/projects/${project.id}/milestone-reviews/open`);
    expect(await open.json()).toEqual({ milestoneIds: ["m1"] });

    const decided = await rest("/findings/security-1/decision", { decision: "ticket" });
    expect(decided.status).toBe(200);
    expect(decided.json.ticket).toMatchObject({ title: "Check the input", stage: "backlog" });
    const again = await mcp("decide_milestone_review_finding", {
      project: "TRL",
      milestone: "m1",
      finding: "security-1",
      decision: "dismiss",
      reason: "No.",
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("already");

    const done = await mcp("mark_milestone_review_done", { project: "TRL", milestone: "m1" });
    expect(done.isError).toBe(false);
    expect((await mcp("list_needs_me")).data.milestoneReviews).toEqual([]);
  });

  it("GivenAWaitingReview_WhenTheCallerCannotReadItsProject_ThenRestAndMcpListNone", async () => {
    const { t, mcp, project, reviews } = await setup({ canRead: () => Promise.resolve(false) });
    await reviews.put(
      {
        projectId: project.id,
        milestoneId: "m1",
        status: "waiting",
        starts: 1,
        runId: null,
        auto: true,
        startedBy: "system",
        startedAt: "2026-12-03T00:00:00.000Z",
        error: null,
        output,
        outputRunId: null,
        decisions: {},
        doneBy: null,
        doneAt: null,
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
      null,
    );

    expect(await (await t.call("/api/milestone-reviews/waiting")).json()).toEqual([]);
    expect((await mcp("list_needs_me")).data.milestoneReviews).toEqual([]);
  });
});
