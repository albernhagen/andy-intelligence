import {
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryWatchdogQueue,
  type PlanChange,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-896 (ADR-0300): a plan change approval queued to finish in the background, over REST, MCP
 * and the queue's callback, in-process. GitHub is faked, as in epic-breakdown-flow.test.ts.
 */

const PUBLIC_URL = "http://localhost";

const waiting = (): PlanChange => ({
  status: "proposed",
  proposal: {
    overview: { what: "Runs by week.", why: "Andy plans weekly.", how: "One chart first." },
    summary: "Adds a milestone for weekly runs.",
    milestones: [
      {
        action: "add",
        milestoneId: null,
        name: "M2: Weekly runs",
        outcome: "Andy sees runs by week.",
        epics: [{ title: "Weekly chart", outcome: "A chart of runs per week." }],
      },
    ],
    ticketsFor: { kind: "new" },
    tickets: [
      {
        title: "Chart route",
        type: "feature",
        size: "S",
        sizeReason: "One route.",
        body: "The chart's data.",
        acceptanceCriteria: ["When Andy opens the chart, the system shall show runs by week."],
        touches: [],
        blockedBy: [],
      },
    ],
    questions: [],
  },
  sections: [],
  answers: {},
  reason: null,
  proposedBy: "system",
  proposedAt: "2026-12-14T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  created: null,
  approvalLeaseUntil: null,
  updatedAt: "2026-12-14T00:00:00.000Z",
});

async function setup(queue: InMemoryWatchdogQueue) {
  const grants = new InMemoryOAuthGrantStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones: new InMemoryMilestoneStore(),
      watchdog: {
        queue,
        publicUrl: PUBLIC_URL,
        invokerEmail: "tasks-invoker@example.iam.gserviceaccount.com",
        verifyInvokerToken: async (jwt: string) => {
          if (jwt !== "invoker") throw new Error("bad token");
        },
      },
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { planChange: waiting() });
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async (path: string, body?: unknown) => {
    const res = await t.call(
      `/api/projects/${project.id}/plan-change${path}`,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  const finish = (token: string | null) =>
    t.call(`/projects/${project.id}/plan-change/approve-finish`, { method: "POST" }, token);
  const created = async () => t.tracker.listTickets(project.id);
  return { t, mcp, rest, finish, project, created };
}

describe("a queued plan change approval (AI-896)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAQueue_WhenAndyApprovesOverRest_Then202AndTheCallbackCreatesTheRecordsOnce", async () => {
    const queue = new InMemoryWatchdogQueue();
    const { rest, finish, project, created } = await setup(queue);

    const approved = await rest("/decision", { decision: "approved" });

    expect(approved.status).toBe(202);
    expect(approved.json).toMatchObject({ queued: true, draft: null });
    expect(approved.json.planChange).toMatchObject({ status: "approving" });
    expect(await created()).toEqual([]);
    const [check] = queue.takeDue(new Date(Date.now() + 60_000));
    expect(check).toMatchObject({ kind: "plan_approve", projectId: project.id });

    // Only the queue's invoker can finish it.
    expect((await finish(null)).status).toBe(401);
    expect((await finish("andy")).status).toBe(401);
    expect(await created()).toEqual([]);

    const first = await finish("invoker");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ outcome: "approved" });
    const again = await finish("invoker");
    expect(await again.json()).toEqual({ outcome: "not_queued" });
    expect((await created()).map((x) => x.title)).toEqual(["Weekly chart", "Chart route"]);
    expect((await rest("")).json.planChange).toMatchObject({
      status: "approved",
      approvalQueuedAt: null,
    });
  });

  it("GivenAQueue_WhenApprovedOverMcp_ThenItReturnsTheSameQueuedState", async () => {
    const { mcp, created } = await setup(new InMemoryWatchdogQueue());

    const approved = await mcp("approve_plan_change", { project: "TRL" });

    expect(approved.isError).toBe(false);
    expect(approved.data).toMatchObject({ queued: true, draft: null });
    expect(approved.data.planChange).toMatchObject({ status: "approving" });
    expect(await created()).toEqual([]);
    // A second approval while it is queued is refused.
    const second = await mcp("approve_plan_change", { project: "TRL" });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("is running");
  });
});
