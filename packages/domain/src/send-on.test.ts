import { InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TicketService } from "./tickets";

/** AI-639: approved stories go on to Ready (Definition of Ready met) or Up next. */

const OWNER = "user:uid-1" as const;
const NOW = new Date("2026-12-08T12:00:00.000Z");

describe("sending approved tickets on (AI-639)", () => {
  let tracker: InMemoryWorkTracker;
  let tickets: TicketService;
  let projectId: string;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker(() => NOW);
    projectId = (await tracker.createProject({ name: "Trail log", key: "TRL" })).id;
    tickets = new TicketService(tracker, null, null, () => NOW);
  });

  const ready = (title: string) =>
    tickets.create(
      projectId,
      {
        title,
        type: "chore",
        body: "Tidy up.",
        size: "S",
        sizeReason: "Small.",
        acceptanceCriteria: ["The tidy is done"],
      },
      OWNER,
    );

  it("GivenATicketMovedSinceItWasCreated_WhenSentOn_ThenItIsLeftWhereItIs", async () => {
    const moved = await ready("Moved by hand");
    await tickets.setUpNext(projectId, moved.id, { upNext: true }, OWNER);
    const fresh = await ready("Fresh");

    await tickets.sendOn([moved, fresh], OWNER);

    const after = await tracker.listTickets(projectId);
    const at = (id: string) => after.find((t) => t.id === id)!;
    expect([at(moved.id).stage, at(moved.id).upNextRank !== null]).toEqual(["backlog", true]);
    expect(at(fresh.id).stage).toBe("ready");
  });

  it("GivenFourTickets_WhenSentOn_ThenTheQueueWakesOnceAndUpNextKeepsDraftOrder", async () => {
    // AI-895: each wake reads every project and the project's lanes, so a batch wakes once.
    let wakes = 0;
    const batch = new TicketService(
      tracker,
      null,
      async () => void wakes++,
      () => NOW,
    );
    const made = [
      await ready("Ready one"),
      await batch.create(projectId, { title: "Idea one" }, OWNER),
      await ready("Ready two"),
      await batch.create(projectId, { title: "Idea two" }, OWNER),
    ];

    await batch.sendOn(made, OWNER);

    expect(wakes).toBe(1);
    const after = await Promise.all(made.map((t) => tracker.getTicket(projectId, t.id)));
    expect(after.map((t) => t!.stage)).toEqual(["ready", "backlog", "ready", "backlog"]);
    const [one, two] = [after[1]!.upNextRank!, after[3]!.upNextRank!];
    expect(one < two).toBe(true);
  });

  it("GivenTheSecondMoveFails_WhenSentOnAndRetried_ThenEachRunWakesTheQueue", async () => {
    // AI-895 review: one wake per batch must not be lost when the batch throws part way.
    let wakes = 0;
    const batch = new TicketService(
      tracker,
      null,
      async () => void wakes++,
      () => NOW,
    );
    const made = [await ready("Ready one"), await ready("Ready two")];
    const update = tracker.updateTicket.bind(tracker);
    const spy = vi.spyOn(tracker, "updateTicket").mockImplementation(async (...args) => {
      if (args[1] === made[1]!.id) throw new Error("write failed");
      return update(...args);
    });

    await expect(batch.sendOn(made, OWNER)).rejects.toThrow("write failed");
    expect(wakes).toBe(1);
    spy.mockRestore();

    // The retry moves ticket two and still wakes, though ticket one is already Ready.
    await batch.sendOn(made, OWNER);
    expect(wakes).toBe(2);
    const after = await Promise.all(made.map((t) => tracker.getTicket(projectId, t.id)));
    expect(after.map((t) => t!.stage)).toEqual(["ready", "ready"]);
  });

  it("GivenATicketWithoutASize_WhenSentOn_ThenItGoesToUpNextForRefine", async () => {
    const bare = await tickets.create(projectId, { title: "Bare idea" }, OWNER);

    await tickets.sendOn([bare], OWNER);

    const after = (await tracker.getTicket(projectId, bare.id))!;
    expect(after.stage).toBe("backlog");
    expect(after.upNextRank).not.toBeNull();
  });
});
