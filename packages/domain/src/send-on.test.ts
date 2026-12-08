import { InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { sendOn } from "./send-on";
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

    await sendOn(tracker, tickets, [moved, fresh], OWNER);

    const after = await tracker.listTickets(projectId);
    const at = (id: string) => after.find((t) => t.id === id)!;
    expect([at(moved.id).stage, at(moved.id).upNextRank !== null]).toEqual(["backlog", true]);
    expect(at(fresh.id).stage).toBe("ready");
  });

  it("GivenATicketWithoutASize_WhenSentOn_ThenItGoesToUpNextForRefine", async () => {
    const bare = await tickets.create(projectId, { title: "Bare idea" }, OWNER);

    await sendOn(tracker, tickets, [bare], OWNER);

    const after = (await tracker.getTicket(projectId, bare.id))!;
    expect(after.stage).toBe("backlog");
    expect(after.upNextRank).not.toBeNull();
  });
});
