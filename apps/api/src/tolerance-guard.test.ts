import { describe, expect, it } from "vitest";
import { systemReasonOf } from "@andy/domain";
import { REPO, githubApp } from "./github/test-app";

/** AI-1069: a `tolerance_lowered` row's Restore button, over HTTP. */

const WEEK = "2026-12-14T00:00:00.000Z";

async function setup() {
  const t = githubApp();
  const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const row = await t.tracker.createTicket(
    project.id,
    {
      title: "Tolerance lowered",
      type: "chore",
      needsAttention: true,
      needsYouReason: systemReasonOf(
        "tolerance_lowered",
        "Needs you: a number crossed.",
        new Date(),
      ),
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
