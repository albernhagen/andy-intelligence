import { InMemoryWorkTracker, WorkTrackerError, type Ticket } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { closeSplitParent } from "./split-parent";

async function setup() {
  const tracker = new InMemoryWorkTracker(() => new Date("2026-12-21T09:00:00.000Z"));
  const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
  const parent = await tracker.createTicket(project.id, { title: "Big" }, "andy");
  const dependent = (over: { title: string }) =>
    tracker.createTicket(project.id, { ...over, blockedBy: [parent.key] }, "andy");
  const get = async (t: Ticket) => (await tracker.getTicket(t.projectId, t.id))!;
  return { tracker, project, parent, dependent, get };
}

describe("closeSplitParent (AI-1085)", () => {
  it("GivenAnOpenQuestion_WhenTheParentCloses_ThenTheQuestionIsWithdrawn", async () => {
    const t = await setup();
    await t.tracker.askQuestions(t.project.id, t.parent.id, [{ text: "Which?" }], "agent:run-1");
    await closeSplitParent(t.tracker, t.parent, [t.parent], ["AI-9"], "Too big");
    const open = await t.tracker.listQuestions({ ticketId: t.parent.id, status: "open" });
    expect(open).toEqual([]);
    expect((await t.get(t.parent)).stage).toBe("cancelled");
  });

  it("GivenAQuestionWithdrawnMeanwhile_WhenTheParentCloses_ThenTheSplitStillFinishes", async () => {
    const t = await setup();
    await t.tracker.askQuestions(t.project.id, t.parent.id, [{ text: "Which?" }], "agent:run-1");
    vi.spyOn(t.tracker, "withdrawQuestion").mockRejectedValueOnce(
      new WorkTrackerError("conflict", "already withdrawn"),
    );
    await closeSplitParent(t.tracker, t.parent, [t.parent], ["AI-9"], "Too big");
    expect((await t.get(t.parent)).stage).toBe("cancelled");
  });

  it("GivenDoneArchivedAndCancelledDependents_WhenTheParentCloses_ThenTheyKeepTheirBlockers", async () => {
    const t = await setup();
    const done = await t.dependent({ title: "Done" });
    await t.tracker.updateTicket(
      done.projectId,
      done.id,
      { stage: { to: "done", reason: null } },
      "andy",
    );
    const cancelled = await t.dependent({ title: "Cancelled" });
    await t.tracker.updateTicket(
      cancelled.projectId,
      cancelled.id,
      { stage: { to: "cancelled", reason: null } },
      "andy",
    );
    const archived = await t.dependent({ title: "Archived" });
    await t.tracker.updateTicket(
      archived.projectId,
      archived.id,
      { fields: { archived: true } },
      "andy",
    );
    const all = await t.tracker.listTickets(t.project.id);
    await closeSplitParent(t.tracker, t.parent, all, ["AI-9"], "Too big");
    for (const d of [done, cancelled, archived]) {
      expect((await t.get(d)).blockedBy).toEqual([t.parent.key]);
    }
  });

  it("GivenAndyEditedADependentAfterTheSnapshot_WhenTheParentCloses_ThenHisEditIsKept", async () => {
    const t = await setup();
    const later = await t.dependent({ title: "Later" });
    const all = await t.tracker.listTickets(t.project.id);
    await t.tracker.updateTicket(
      later.projectId,
      later.id,
      { fields: { blockedBy: [t.parent.key, "AI-77"] } },
      "andy",
    );
    await closeSplitParent(t.tracker, t.parent, all, ["AI-9", "AI-10"], "Too big");
    expect((await t.get(later)).blockedBy).toEqual(["AI-9", "AI-10", "AI-77"]);
  });

  it("GivenALongReason_WhenTheParentCloses_ThenTheStageReasonFitsIn500Characters", async () => {
    const t = await setup();
    await closeSplitParent(t.tracker, t.parent, [t.parent], ["AI-9"], "x".repeat(600));
    const events = await t.tracker.listEvents(t.parent.projectId, t.parent.id);
    const stage = events.find((e) => e.kind === "stage_changed");
    expect(stage?.body).toHaveLength(500);
    expect(stage?.body?.startsWith("Split into AI-9: x")).toBe(true);
  });
});
