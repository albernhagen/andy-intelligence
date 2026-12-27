import { describe, expect, it } from "vitest";
import { dashboardWindow, systemReasonOf } from "@andy/domain";
import { REPO, githubApp } from "./github/test-app";

/** AI-1069: a `tolerance_lowered` row's Restore button, over HTTP. */

const WEEK = "2026-12-14T00:00:00.000Z";
/** A fixed Wednesday: the tests never read the wall clock (AI-1279). */
const NOW = new Date("2026-12-23T12:00:00.000Z");

async function setup() {
  const t = githubApp({ now: () => NOW });
  const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const row = await t.tracker.createTicket(
    project.id,
    {
      title: "Tolerance lowered",
      type: "chore",
      needsAttention: true,
      needsYouReason: systemReasonOf("tolerance_lowered", "Needs you: a number crossed.", NOW),
    },
    "system",
  );
  await t.tracker.updateProject(project.id, {
    autoBuildMaxSize: "S",
    toleranceDrop: {
      week: WEEK,
      at: WEEK,
      previous: { size: "M", risk: "low", confidence: "medium" },
      lowered: { size: "S", risk: "low", confidence: "medium" },
      ticketId: row.id,
    },
  });
  const restore = (ticketId: string, token?: null) =>
    t.call(
      `/api/projects/${project.id}/tickets/${ticketId}/restore-tolerance`,
      { method: "POST" },
      ...(token === null ? [null] : []),
    );
  return { ...t, project, row, restore };
}

describe("POST /api/projects/:id/tickets/:ticketId/restore-tolerance", () => {
  it("GivenALoweredToleranceRow_WhenAndyRestores_ThenTheToleranceReturnsAndTheRowClears", async () => {
    const { tracker, project, row, restore } = await setup();
    const res = await restore(row.id);
    expect(res.status).toBe(200);
    const after = (await tracker.getProject(project.id))!;
    expect(after.autoBuildMaxSize).toBe("M");
    expect(after.toleranceDrop).toMatchObject({ week: WEEK, previous: null, ticketId: null });
    const ticket = (await tracker.getTicket(project.id, row.id))!;
    expect(ticket.stage).toBe("done");
    expect(ticket.needsAttention).toBe(false);
  });

  it("GivenATicketThatIsNotARow_WhenRestored_Then422AndNothingChanges", async () => {
    const { tracker, project, restore } = await setup();
    const other = await tracker.createTicket(project.id, { title: "Other" }, "system");
    expect((await restore(other.id)).status).toBe(422);
    expect((await tracker.getProject(project.id))!.autoBuildMaxSize).toBe("S");
  });

  it("GivenNoToken_WhenRestored_Then401", async () => {
    const { row, restore } = await setup();
    expect((await restore(row.id, null)).status).toBe(401);
  });
});

describe("GET /api/tolerance-review and POST /api/tolerance-review/accept (AI-1250)", () => {
  it("GivenAQuietProject_WhenReviewed_ThenNoLimitChangeIsRecommendedAndAcceptingIsRefused", async () => {
    const { tracker, project, call } = await setup();
    const res = await call("/api/tolerance-review");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: string[];
      minWeeks: number;
      limits: { outcome: string; recommendation: { action: string } | null }[];
    };
    expect(body.projects).toEqual(["AI"]);
    expect(body.minWeeks).toBe(8);
    expect(body.limits.map((l) => l.outcome)).toEqual([
      "cleanMergeShare",
      "fixTasksPerPr",
      "postDeployFailures",
      "reverts",
    ]);
    // Nothing merged: no share or ratio to review. No failures or reverts: 12 weeks of 0, kept.
    expect(body.limits.map((l) => l.recommendation?.action ?? null)).toEqual([
      null,
      null,
      "keep",
      "keep",
    ]);
    const accept = await call("/api/tolerance-review/accept", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "reverts", limit: 2 }),
    });
    expect(accept.status).toBe(422);
    expect((await tracker.getProject(project.id))!.outcomeLimits).toEqual({});
  });

  it("GivenARestoredRevertsDrop_WhenAndyAccepts_ThenOnlyTheRevertsLimitChanges", async () => {
    const { tracker, runs, project, call } = await setup();
    // Last finished UTC week: two reverted agent PRs, and the drop they caused, restored.
    const window = dashboardWindow(NOW, 2);
    const week = window.from.toISOString();
    for (const n of [1, 2]) {
      const r = await runs.create({
        projectId: project.id,
        ticketId: `t${n}`,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
        tier: null,
      });
      const endedAt = new Date(window.from.getTime() + n * 3_600_000).toISOString();
      await runs.update(r.id, { status: "succeeded", startedAt: endedAt, endedAt }, ["queued"]);
      await runs.update(r.id, { outcome: "reverted" }, ["succeeded"]);
    }
    await tracker.updateProject(project.id, {
      toleranceDropLog: [{ week, outcomes: ["reverts"], restored: true, first: true }],
    });
    const body = (await (await call("/api/tolerance-review")).json()) as {
      limits: { outcome: string; recommendation: { action: string; limit: number } | null }[];
    };
    expect(body.limits.find((l) => l.outcome === "reverts")!.recommendation).toMatchObject({
      action: "change",
      limit: 2,
    });
    const accept = (token?: string) =>
      call(
        "/api/tolerance-review/accept",
        { method: "POST", body: JSON.stringify({ outcome: "reverts", limit: 2 }) },
        ...(token ? [token] : []),
      );
    expect((await accept("stranger")).status).toBe(403);
    expect((await tracker.getProject(project.id))!.outcomeLimits).toEqual({});
    const res = await accept();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "reverts", limit: 2, projects: ["AI"] });
    expect((await tracker.getProject(project.id))!.outcomeLimits).toEqual({ reverts: 2 });
  });

  it("GivenNoSignIn_WhenReviewed_Then401", async () => {
    const { call } = await setup();
    expect((await call("/api/tolerance-review", {}, null)).status).toBe(401);
  });
});
