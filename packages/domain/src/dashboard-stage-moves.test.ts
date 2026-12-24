import {
  InMemoryStageMoveStore,
  InMemoryWorkTracker,
  type StoredStageMoves,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { DashboardStageMoves, MAX_HISTORY_READS } from "./dashboard-stage-moves";

/** AI-625, ADR-0228: changed tickets' stage moves, cached on the instance and stored. */

async function setup() {
  const tracker = new InMemoryWorkTracker(() => new Date("2026-12-07T10:00:00.000Z"));
  const project = await tracker.createProject({ name: "AI", key: "AI" });
  const t = await tracker.createTicket(project.id, { title: "x" }, "andy");
  const moved = await tracker.updateTicket(
    project.id,
    t.id,
    { stage: { to: "ready", forced: false, reason: null } },
    "andy",
  );
  const store = new InMemoryStageMoveStore();
  let now = Date.parse("2026-12-07T11:00:00.000Z");
  const clock = { set: (iso: string) => (now = Date.parse(iso)) };
  const moves = new DashboardStageMoves(tracker, store, () => now);
  return { tracker, store, moves, ticket: moved, clock };
}

describe("DashboardStageMoves (AI-625)", () => {
  it("GivenAChangedTicket_WhenRead_ThenItsHistoryIsReadOnceAndItsMovesStored", async () => {
    const { tracker, store, moves, ticket } = await setup();

    const read = await moves.forTickets("ai", [ticket]);

    expect(read.complete).toBe(true);
    expect(read.moves.get(ticket.id)!.map((e) => e.data)).toEqual([
      expect.objectContaining({ from: "backlog", to: "ready" }),
    ]);
    const [record] = await store.get("ai", [ticket.id]);
    expect(record).toMatchObject({
      ticketUpdatedAt: ticket.updatedAt,
      readAt: "2026-12-07T11:00:00.000Z",
      moves: [{ from: "backlog", to: "ready" }],
    });
    const histories = vi.spyOn(tracker, "listStageChanges");
    await moves.forTickets("ai", [ticket]);
    expect(histories).not.toHaveBeenCalled();
  });

  it("GivenAHistoryFullOfComments_WhenRead_ThenOnlyTheStageMovesAreRead", async () => {
    const { tracker, store, ticket } = await setup();
    for (let i = 0; i < 5; i++) await tracker.addComment("ai", ticket.id, `note ${i}`, "andy");
    const histories = vi.spyOn(tracker, "listEvents");
    const moves = vi.spyOn(tracker, "listStageChanges");

    const read = await new DashboardStageMoves(tracker, store).forTickets("ai", [ticket]);

    expect(histories).not.toHaveBeenCalled();
    expect(moves).toHaveBeenCalledTimes(1);
    expect(await moves.mock.results[0]!.value).toHaveLength(1);
    expect(read.moves.get(ticket.id)).toHaveLength(1);
  });

  it("GivenARecordReadTooSoonAfterTheChange_WhenRead_ThenTheHistoryIsReadAgain", async () => {
    const { tracker, store, ticket } = await setup();
    const soon: StoredStageMoves = {
      projectId: "ai",
      ticketId: ticket.id,
      ticketUpdatedAt: ticket.updatedAt,
      readAt: ticket.updatedAt,
      moves: [],
      raises: [],
    };
    await store.put([soon]);
    const histories = vi.spyOn(tracker, "listStageChanges");

    const read = await new DashboardStageMoves(tracker, store).forTickets("ai", [ticket]);

    expect(histories).toHaveBeenCalledTimes(1);
    expect(read.moves.get(ticket.id)).toHaveLength(1);
  });

  it("GivenAFlaggedTicket_WhenRead_ThenItsRaiseTimesAreReadWithOneNarrowReadAndStored", async () => {
    const { tracker, store, ticket } = await setup();
    const flagged = await tracker.updateTicket(
      "ai",
      ticket.id,
      { fields: { needsAttention: true } },
      "andy",
    );
    const raises = vi.spyOn(tracker, "listNeedsYouRaises");
    const at = () => Date.parse("2026-12-07T11:00:00.000Z");
    const shape = (events: readonly { kind: string; createdAt: string }[]) =>
      events.map((e) => [e.kind, e.createdAt]);

    const read = await new DashboardStageMoves(tracker, store, at).forTickets("ai", [flagged]);

    expect(raises).toHaveBeenCalledTimes(1);
    expect(read.moves.get(ticket.id)!.map((e) => e.kind)).toEqual([
      "stage_changed",
      "fields_changed",
    ]);
    const [record] = await store.get("ai", [ticket.id]);
    expect(record!.raises).toEqual(["2026-12-07T10:00:00.000Z"]);
    // Another instance reads the stored record, not the history: the same moves and raises.
    const again = await new DashboardStageMoves(tracker, store, at).forTickets("ai", [flagged]);
    expect(raises).toHaveBeenCalledTimes(1);
    expect(shape(again.moves.get(ticket.id)!)).toEqual(shape(read.moves.get(ticket.id)!));
  });

  it("GivenARecordStoredBeforeRaisesExisted_WhenRead_ThenTheHistoryIsReadAgain", async () => {
    const { tracker, store, ticket } = await setup();
    await store.put([
      {
        projectId: "ai",
        ticketId: ticket.id,
        ticketUpdatedAt: ticket.updatedAt,
        readAt: "2026-12-07T10:30:00.000Z",
        moves: [],
      },
    ]);
    const raises = vi.spyOn(tracker, "listNeedsYouRaises");

    const read = await new DashboardStageMoves(tracker, store).forTickets("ai", [ticket]);

    expect(raises).toHaveBeenCalledTimes(1);
    expect(read.moves.get(ticket.id)).toHaveLength(1);
    expect((await store.get("ai", [ticket.id]))[0]!.raises).toEqual([]);
  });

  it("GivenTheTicketChangedSinceItsRecord_WhenRead_ThenTheHistoryIsReadAgain", async () => {
    const { tracker, store, moves, ticket } = await setup();
    await moves.forTickets("ai", [ticket]);
    const changed = { ...ticket, updatedAt: "2026-12-07T10:30:00.000Z" };
    const histories = vi.spyOn(tracker, "listStageChanges");

    await new DashboardStageMoves(tracker, store).forTickets("ai", [changed]);

    expect(histories).toHaveBeenCalledTimes(1);
  });

  it("GivenMoreHistoriesToReadThanTheCap_WhenRead_ThenTheRestAreLeftOutAndItSaysIncomplete", async () => {
    const { tracker, moves, ticket } = await setup();
    vi.spyOn(tracker, "listStageChanges").mockResolvedValue([]);
    const many = Array.from({ length: MAX_HISTORY_READS + 1 }, (_, i) => ({
      ...ticket,
      id: `t${i}`,
    }));

    const read = await moves.forTickets("ai", many);

    expect(read.complete).toBe(false);
    expect(read.moves.size).toBe(MAX_HISTORY_READS);
  });

  it("GivenTheStoreFailsToWrite_WhenRead_ThenTheMovesAreStillReturned", async () => {
    const { store, moves, ticket } = await setup();
    vi.spyOn(store, "put").mockRejectedValue(new Error("down"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const read = await moves.forTickets("ai", [ticket]);

    expect(read.complete).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stage moves not stored"));
  });

  it("GivenACachedEntryAnHourOld_WhenRead_ThenTheStoreIsAskedAgain", async () => {
    const { store, moves, ticket, clock } = await setup();
    await moves.forTickets("ai", [ticket]);
    const get = vi.spyOn(store, "get");

    clock.set("2026-12-07T11:59:59.000Z");
    await moves.forTickets("ai", [ticket]);
    expect(get).toHaveBeenLastCalledWith("ai", []);

    clock.set("2026-12-07T12:00:00.000Z");
    await moves.forTickets("ai", [ticket]);
    expect(get).toHaveBeenLastCalledWith("ai", [ticket.id]);
  });
});
