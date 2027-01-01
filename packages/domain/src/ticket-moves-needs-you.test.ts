import { InMemoryWorkTracker, type NeedsYouCause, type NewTicket, type Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TicketService } from "./tickets";

const readyStory: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

/** AI-1340: MCP `move_ticket` to done does what the web Needs-you box's Move to Done does. */
describe("a session's move to Done of a ticket its Needs-you step settles", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  const stageOf = async (id: string) => (await tracker.getTicket(projectId, id))?.stage;
  const flagTodo = async (id: string, cause: NeedsYouCause = "todo") =>
    tracker.updateTicket(
      projectId,
      id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause,
            note: "A step for you.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );

  it("GivenAHandStepInBacklog_WhenAndyMovesItToDone_ThenForcedToDoneAsTheWebButtonDoes", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await flagTodo(t.id);
    const moved = await service.moveBySession(t.key, "done", "andy");
    expect(moved.stage).toBe("done");
    expect((await tracker.listEvents(projectId, t.id)).at(-1)).toMatchObject({
      kind: "stage_changed",
      actor: "andy",
      data: { from: "backlog", to: "done", forced: true },
    });
  });

  // AI-1543: the row the removed weekly Tolerance guard left.
  it("GivenALeftoverToleranceRowInBacklog_WhenAndyMovesItToDone_ThenItCloses", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await flagTodo(t.id, "tolerance_lowered");
    const moved = await service.moveBySession(t.key, "done", "andy");
    expect(moved).toMatchObject({ stage: "done", needsAttention: false });
  });

  it("GivenAHandStepInBacklog_WhenAnAgentMovesItToDone_ThenRefusedAndUnchanged", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await flagTodo(t.id);
    await expect(service.moveBySession(t.key, "done", "agent:r1")).rejects.toThrow(
      "forward is one step at a time",
    );
    expect(await stageOf(t.id)).toBe("backlog");
  });

  it("GivenAnUnflaggedBacklogTicket_WhenAndyMovesItToDone_ThenRefusedAsBefore", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await expect(service.moveBySession(t.key, "done", "andy")).rejects.toThrow(
      "forward is one step at a time",
    );
    expect(await stageOf(t.id)).toBe("backlog");
  });

  it("GivenAHandStepWithAnOpenPrOrATaskInFlight_WhenAndyMovesItToDone_ThenRefusedWithWhy", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await flagTodo(t.id);
    const pr = { number: 9, url: "https://github.com/a/b/pull/9" };
    await tracker.linkPullRequest(projectId, t.id, { ...pr, state: "open" }, "system");
    await expect(service.moveBySession(t.key, "done", "andy")).rejects.toThrow("PR #9 is open");
    await tracker.linkPullRequest(projectId, t.id, { ...pr, state: "closed" }, "system");
    const activeForTicket = vi.fn(async () => [{ id: "run-2" } as Run]);
    service = new TicketService(tracker, { cancelForTicket: vi.fn(), activeForTicket });
    await expect(service.moveBySession(t.key, "done", "andy")).rejects.toThrow(
      "agent task run-2 is in flight",
    );
    expect(await stageOf(t.id)).toBe("backlog");
  });
});
