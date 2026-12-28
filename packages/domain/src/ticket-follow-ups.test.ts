import {
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type Assumption,
  type QueuedCheck,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TicketService } from "./tickets";

/**
 * AI-1088: a held accept's repair refine and a closed ticket's follow-ups run on the queue after
 * the user's action answered; inline with no queue.
 */

const NOW = new Date("2026-12-22T12:00:00.200Z");
const AT = "2026-12-22T12:00:02.000Z";

function held(): Assumption {
  return {
    id: "run1-a1",
    text: "Compute it when read.",
    question: "Store it or compute it?",
    options: ["Compute it when read", "Store it"],
    cost: "direction",
    confidence: "unsure",
    demotedBy: "daily_cap",
    runId: "run1",
    status: "assumed",
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: NOW.toISOString(),
    context: "Why it matters.",
    choices: [
      { label: "Compute it when read", consequence: "No new store." },
      { label: "Store it", consequence: "A new store." },
    ],
    recommendation: { answer: "Compute it when read", reason: "No new store." },
  };
}

describe("TicketService follow-ups (AI-1088)", () => {
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  let dispatchNext: ReturnType<typeof vi.fn<(projectId: string) => Promise<unknown>>>;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    queue = new InMemoryWatchdogQueue();
    dispatchNext = vi.fn(async () => null);
    service = new TicketService(tracker, null, dispatchNext, () => NOW);
    service.setFollowUpQueue(queue);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  const queued = (): QueuedCheck[] => [...queue.queued.values()];

  /** An Up next ticket whose only held question, once accepted, leaves Ready fields missing. */
  async function heldTicket() {
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy", {
      upNext: true,
    });
    await tracker.updateTicket(
      projectId,
      t.id,
      { fields: { refineAssumptions: [held()] } },
      "andy",
    );
    dispatchNext.mockClear();
    return t;
  }

  describe("a held accept", () => {
    it("GivenAQueue_WhenAndyAcceptsAHeldQuestion_ThenItAnswersAndTheRepairRefineIsQueuedAsHim", async () => {
      const repair = vi.fn(async () => true);
      service.setHeldAccepted(repair);
      const t = await heldTicket();

      await service.acceptAssumption(projectId, t.id, "run1-a1", "user:u1");

      expect(repair).not.toHaveBeenCalled();
      expect(dispatchNext).not.toHaveBeenCalled();
      expect(queued()).toEqual([{ kind: "held_accept", projectId, ticketId: t.id, at: AT }]);
      expect(await service.finishHeldAccept(projectId, t.id)).toBe("started");
      expect(repair).toHaveBeenCalledWith(projectId, t.id, "user:u1");
    });

    it("GivenNoQueue_WhenAndyAcceptsAHeldQuestion_ThenTheRepairRefineStartsInline", async () => {
      service.setFollowUpQueue(null);
      const repair = vi.fn(async () => true);
      service.setHeldAccepted(repair);
      const t = await heldTicket();

      await service.acceptAssumption(projectId, t.id, "run1-a1", "user:u1");

      expect(repair).toHaveBeenCalledWith(projectId, t.id, "user:u1");
      expect(queued()).toEqual([]);
    });

    it("GivenAnyAcceptingActor_WhenQueued_ThenTheCheckNamesNoActorAndTheStepRunsAsTheAccepter", async () => {
      const repair = vi.fn(async () => true);
      service.setHeldAccepted(repair);
      const t = await heldTicket();

      await service.acceptAssumption(projectId, t.id, "run1-a1", "user:a@b.example");

      expect(queued()).toEqual([{ kind: "held_accept", projectId, ticketId: t.id, at: AT }]);
      expect(repair).not.toHaveBeenCalled();
      await service.finishHeldAccept(projectId, t.id);
      expect(repair).toHaveBeenCalledWith(projectId, t.id, "user:a@b.example");
    });

    it("GivenNoHeldAcceptOnTheTicket_WhenTheQueuedAcceptRuns_ThenNothingStarts", async () => {
      const repair = vi.fn(async () => true);
      service.setHeldAccepted(repair);
      const t = await heldTicket();

      expect(await service.finishHeldAccept(projectId, t.id)).toBe("not_started");
      expect(repair).not.toHaveBeenCalled();
      expect(dispatchNext).not.toHaveBeenCalled();
    });

    it("GivenTheRepairRefineDoesNotStart_WhenTheQueuedAcceptRuns_ThenTheDispatcherRuns", async () => {
      service.setHeldAccepted(async () => false);
      const t = await heldTicket();
      await service.acceptAssumption(projectId, t.id, "run1-a1", "user:u1");
      dispatchNext.mockClear();
      expect(await service.finishHeldAccept(projectId, t.id)).toBe("dispatched");
      expect(dispatchNext).toHaveBeenCalledWith(projectId);
    });
  });

  describe("a closed ticket", () => {
    async function blockedElsewhere(blocker: string) {
      const other = await tracker.createProject({ name: "MEDI", key: "MEDI" });
      const t = await tracker.createTicket(other.id, { type: "chore", title: "y" }, "andy");
      await tracker.updateTicket(
        other.id,
        t.id,
        { fields: { blockedBy: [blocker] }, stage: { to: "ready", forced: true, reason: null } },
        "andy",
      );
      return other.id;
    }

    it("GivenAQueue_WhenATicketMovesToDone_ThenItAnswersWithoutReadingOtherProjects", async () => {
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
      const other = await blockedElsewhere(t.key);
      const listProjects = vi.spyOn(tracker, "listProjects");

      await service.move(projectId, t.id, "done", "andy", { force: true });

      expect(listProjects).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      expect(queued()).toEqual([
        { kind: "ticket_closed", projectId, ticketId: t.id, wakeOwn: true, at: AT },
      ]);

      expect(await service.finishClosed(projectId, t.id, true)).toBe("done");
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ id: t.id, stage: "done" }));
      expect(dispatchNext).toHaveBeenCalledWith(other);
    });

    it("GivenAQueue_WhenATicketIsCancelled_ThenTheClosedHookIsQueued", async () => {
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");

      await service.cancel(projectId, t.id, "andy");

      expect(closed).not.toHaveBeenCalled();
      expect(queued()).toEqual([
        { kind: "ticket_closed", projectId, ticketId: t.id, wakeOwn: false, at: AT },
      ]);
      expect(await service.finishClosed(projectId, t.id, false)).toBe("cancelled");
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ stage: "cancelled" }));
    });

    it("GivenNoQueue_WhenATicketMovesToDone_ThenItsFollowUpsRunInline", async () => {
      service.setFollowUpQueue(null);
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
      const other = await blockedElsewhere(t.key);

      await service.move(projectId, t.id, "done", "andy", { force: true });

      expect(closed).toHaveBeenCalled();
      expect(dispatchNext).toHaveBeenCalledWith(other);
    });

    it("GivenTheHeldReleaseFails_WhenTheQueuedFollowUpsRun_ThenTheDeliveryFailsAndItsRetryReleases", async () => {
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      const release = vi
        .fn<(ticket: Ticket) => Promise<void>>()
        .mockRejectedValueOnce(new Error("listTickets failed"))
        .mockResolvedValue(undefined);
      service.setHeldRelease(release);
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
      await service.move(projectId, t.id, "done", "andy", { force: true });

      await expect(service.finishClosed(projectId, t.id, true)).rejects.toThrow("listTickets");
      expect(closed).not.toHaveBeenCalled();

      expect(await service.finishClosed(projectId, t.id, true)).toBe("done");
      expect(release).toHaveBeenCalledTimes(2);
      expect(closed).toHaveBeenCalledTimes(1);
    });

    it("GivenNoQueueAndTheHeldReleaseFails_WhenATicketMovesToDone_ThenTheMoveStandsAndTheHookRuns", async () => {
      service.setFollowUpQueue(null);
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      service.setHeldRelease(async () => {
        throw new Error("listTickets failed");
      });
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");

      await service.move(projectId, t.id, "done", "andy", { force: true });

      expect((await tracker.getTicket(projectId, t.id))!.stage).toBe("done");
      expect(closed).toHaveBeenCalled();
    });

    it("GivenATicketReopenedSinceItsClose_WhenTheQueuedFollowUpsRun_ThenNothingRuns", async () => {
      const closed = vi.fn(async () => {});
      service.setTicketClosed(closed);
      const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
      expect(await service.finishClosed(projectId, t.id, true)).toBe("open");
      expect(await service.finishClosed(projectId, "gone", true)).toBe("not_found");
      expect(closed).not.toHaveBeenCalled();
      expect(dispatchNext).not.toHaveBeenCalled();
    });
  });
});
