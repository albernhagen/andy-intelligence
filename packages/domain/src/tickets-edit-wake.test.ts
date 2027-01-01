import { InMemoryWorkTracker, type NewTicket } from "@andy/contracts";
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

describe("an edit that may let a Ready ticket start (AI-1572)", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;
  const dispatchNext = vi.fn(async (): Promise<null> => null);

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker, null, dispatchNext);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
    dispatchNext.mockClear();
  });

  async function readyTicket(input: Partial<NewTicket> = {}) {
    const t = await service.create(projectId, { ...readyStory, ...input }, "andy");
    await service.move(projectId, t.id, "ready", "andy");
    dispatchNext.mockClear();
    return t;
  }

  it.each([
    ["touches", { touches: ["apps/web/src/App.tsx"] }],
    ["size", { size: "L" as const }],
    ["overrides", { overrides: { assignee: "claude-code" as const } }],
  ])(
    "GivenAReadyTicket_WhenIts%sChange_ThenItsProjectIsWokenOnce",
    async (_field, fields: Parameters<TicketService["update"]>[2]) => {
      const t = await readyTicket();

      await service.update(projectId, t.id, fields, "andy");

      expect(dispatchNext.mock.calls).toEqual([[projectId]]);
    },
  );

  it("GivenAReadyTicket_WhenItsBlockedByChanges_ThenItsProjectIsWokenOnce", async () => {
    const blocker = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    const t = await readyTicket({ blockedBy: [blocker.key] });

    await service.update(projectId, t.id, { blockedBy: [] }, "andy");

    expect(dispatchNext.mock.calls).toEqual([[projectId]]);
  });

  it("GivenAReadyTicket_WhenOtherFieldsChangeOrValuesStayTheSame_ThenNothingIsWoken", async () => {
    const t = await readyTicket();
    const { touches, blockedBy, size, overrides } = (await tracker.getTicket(projectId, t.id))!;

    await service.update(projectId, t.id, { title: "Renamed" }, "andy");
    await service.update(projectId, t.id, { touches, blockedBy, size, overrides }, "andy");

    expect(dispatchNext).not.toHaveBeenCalled();
  });

  it("GivenATicketNotInReady_WhenItsTouchesChange_ThenNothingIsWoken", async () => {
    const t = await service.create(projectId, readyStory, "andy");

    await service.update(projectId, t.id, { touches: ["apps/web/src/App.tsx"] }, "andy");

    expect(dispatchNext).not.toHaveBeenCalled();
  });

  it("GivenAReadyEpic_WhenItsOverridesChange_ThenItsProjectIsWokenOnce", async () => {
    const epic = await service.create(projectId, { title: "Boards", type: "epic" }, "andy");
    await tracker.updateTicket(
      projectId,
      epic.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );

    await service.update(projectId, epic.id, { overrides: { assignee: "me" } }, "andy");

    expect(dispatchNext.mock.calls).toEqual([[projectId]]);
  });

  it("GivenTheWakeFails_WhenAReadyTicketsTouchesChange_ThenTheEditIsSavedAndTheErrorLogged", async () => {
    const t = await readyTicket();
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    dispatchNext.mockRejectedValueOnce(new Error("firestore down"));

    const updated = await service.update(projectId, t.id, { touches: ["a.ts"] }, "andy");

    expect(updated.touches).toEqual(["a.ts"]);
    expect((await tracker.getTicket(projectId, t.id))?.touches).toEqual(["a.ts"]);
    expect(logs.mock.calls.flat().join("\n")).toMatch(/dispatch after an edit failed/);
    logs.mockRestore();
  });
});
