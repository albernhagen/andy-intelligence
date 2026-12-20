import { InMemoryWorkTracker, WorkTrackerError, compareRanks } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_UP_NEXT_BATCH, TicketService } from "./tickets";

// AI-999: several Ideas move to Up next in one action.
describe("TicketService.setUpNextMany", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;
  const dispatchNext = vi.fn(async () => null);

  beforeEach(async () => {
    dispatchNext.mockClear();
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker, null, dispatchNext);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  const idea = (title: string) => service.create(projectId, { title }, "andy");

  it("GivenThreeIdeas_WhenMovedTogether_ThenAllEnterUpNextAfterTheExistingOnesInTheOrderGiven", async () => {
    const first = await service.create(projectId, { title: "Old" }, "andy", { upNext: true });
    const [a, b, c] = [await idea("A"), await idea("B"), await idea("C")];
    dispatchNext.mockClear();

    const result = await service.setUpNextMany(projectId, [c.id, a.id, b.id], "andy");

    expect(result.skipped).toEqual([]);
    expect(result.moved.map((t) => t.key)).toEqual([c.key, a.key, b.key]);
    const ranks = [first.upNextRank!, ...result.moved.map((t) => t.upNextRank!)];
    expect([...ranks].sort(compareRanks)).toEqual(ranks);
    expect(new Set(ranks).size).toBe(4);
    expect(result.moved.every((t) => t.upNextAt !== null)).toBe(true);
    // The queue wakes once for the batch, not once per ticket.
    expect(dispatchNext).toHaveBeenCalledTimes(1);
  });

  it("GivenAnUpNextTicketAndOneInReady_WhenInTheBatch_ThenTheyAreSkippedWithReasonsAndTheRestMove", async () => {
    const already = await service.create(projectId, { title: "Up" }, "andy", { upNext: true });
    const ready = await idea("Ready one");
    await tracker.updateTicket(
      projectId,
      ready.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    const fresh = await idea("Fresh");

    const result = await service.setUpNextMany(
      projectId,
      [already.id, ready.id, fresh.id, "00000000-0000-4000-8000-000000000000"],
      "andy",
    );

    expect(result.moved.map((t) => t.id)).toEqual([fresh.id]);
    expect(result.skipped).toEqual([
      { ticketId: already.id, key: already.key, reason: "already_up_next" },
      { ticketId: ready.id, key: ready.key, reason: "not_in_backlog" },
      { ticketId: "00000000-0000-4000-8000-000000000000", key: null, reason: "not_found" },
    ]);
  });

  it("GivenNothingMoves_WhenTheBatchEnds_ThenTheQueueIsNotWoken", async () => {
    const already = await service.create(projectId, { title: "Up" }, "andy", { upNext: true });
    dispatchNext.mockClear();
    await service.setUpNextMany(projectId, [already.id], "andy");
    expect(dispatchNext).not.toHaveBeenCalled();
  });

  it("GivenTheSameTicketTwice_WhenMoved_ThenItMovesOnce", async () => {
    const a = await idea("A");
    const result = await service.setUpNextMany(projectId, [a.id, a.id], "andy");
    expect(result.moved).toHaveLength(1);
    expect(result.skipped).toEqual([]);
  });

  it("GivenTooManyOrNoTickets_WhenMoved_ThenItIsRefusedBeforeAnyRead", async () => {
    const list = vi.spyOn(tracker, "listTickets");
    const ids = Array.from(
      { length: MAX_UP_NEXT_BATCH + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    await expect(service.setUpNextMany(projectId, ids, "andy")).rejects.toMatchObject({
      code: "invalid_transition",
    });
    await expect(service.setUpNextMany(projectId, [], "andy")).rejects.toMatchObject({
      code: "invalid_transition",
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("GivenAnAgent_WhenItMovesABatch_ThenItIsRefused", async () => {
    const a = await idea("A");
    await expect(service.setUpNextMany(projectId, [a.id], "agent:r1")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("GivenATicketChangedSinceTheRead_WhenWritten_ThenItIsSkippedAsChangedAndTheOthersMove", async () => {
    const [a, b] = [await idea("A"), await idea("B")];
    const real = tracker.updateTicket.bind(tracker);
    vi.spyOn(tracker, "updateTicket").mockImplementation(async (p, id, patch, actor) => {
      if (id === a.id) {
        throw new WorkTrackerError("conflict", "changed");
      }
      return real(p, id, patch, actor);
    });
    const result = await service.setUpNextMany(projectId, [a.id, b.id], "andy");
    expect(result.moved.map((t) => t.id)).toEqual([b.id]);
    expect(result.skipped).toEqual([{ ticketId: a.id, key: a.key, reason: "changed" }]);
  });
});
