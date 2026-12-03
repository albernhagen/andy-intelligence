import {
  InMemoryCodeHost,
  InMemoryMilestoneStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type MilestoneStatus,
  type NewTicket,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { RefineDispatcher } from "./refine-dispatch";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/**
 * AI-306: M4.36: refine and build dispatch start a ticket only when its milestone is approved or
 * it has none (ADR-0131). A held ticket stays where it is; a milestone that can't be read holds.
 */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const AT = "2026-11-21T12:00:00.000Z";

const ready = (title: string, extra: Partial<NewTicket> = {}): NewTicket => ({
  type: "feature",
  title,
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
  size: "S",
  sizeReason: "one screen",
  touches: [`areas/${title}/**`],
  ...extra,
});

describe("milestone holds at dispatch (AI-306)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let milestones: InMemoryMilestoneStore;
  let runs: RunService;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse(AT);
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    milestones = new InMemoryMilestoneStore();
    const host = new InMemoryCodeHost([REPO]);
    runs = new RunService(tracker, runStore, new WorkflowExecutor(host), now, null, null, host);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
    });
  });

  const builder = (store: Pick<InMemoryMilestoneStore, "get"> | null = milestones) =>
    new BuildDispatcher(tracker, runStore, runs, now, null, null, null, store);

  const milestone = (id: string, status: MilestoneStatus) =>
    milestones.create({
      id,
      projectId,
      name: `M${id}: Things`,
      outcome: "Things work.",
      order: Number(id),
      status,
      createdAt: AT,
      updatedAt: AT,
    });

  /**
   * An epic in `milestoneId`. Nothing writes a ticket's milestone until AI-304: M4.34, so the
   * test sets it on the fake's stored ticket, as that write will.
   */
  const epicIn = async (milestoneId: string | null, parentId: string | null = null) => {
    const epic = await tracker.createTicket(
      projectId,
      { title: "Epic", type: "epic", parentId },
      "andy",
    );
    const stored = (tracker as unknown as { tickets: Map<string, Ticket> }).tickets.get(epic.id)!;
    stored.milestoneId = milestoneId;
    return epic;
  };

  const inReady = async (title: string, parentId: string | null) => {
    const t = await tracker.createTicket(projectId, ready(title, { parentId }), "andy");
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };

  const builds = async (ticketId: string) =>
    (await runStore.listForTicket(projectId, ticketId)).length;
  const decision = async () => (await tracker.getProject(projectId))!.lastDispatch?.decision;

  describe("build", () => {
    it("GivenATicketInAParkedMilestone_WhenNext_ThenItStaysInReadyAndTheNextTicketStarts", async () => {
      await milestone("6", "parked");
      const held = await inReady("Held", (await epicIn("6")).id);
      const free = await inReady("Free", null);
      const run = await builder().next(projectId);
      expect(run?.ticketId).toBe(free.id);
      expect(await builds(held.id)).toBe(0);
      expect((await tracker.getTicket(projectId, held.id))!.stage).toBe("ready");
    });

    it("GivenOnlyHeldTickets_WhenNext_ThenNothingStartsAndTheDecisionSaysMilestoneHeld", async () => {
      await milestone("6", "not_reviewed");
      const held = await inReady("Held", (await epicIn("6")).id);
      expect(await builder().next(projectId)).toBeNull();
      expect(await builds(held.id)).toBe(0);
      expect(await decision()).toBe("milestone_held");
    });

    it("GivenATicketInAnApprovedMilestone_WhenNext_ThenItStarts", async () => {
      await milestone("5", "approved");
      const ticket = await inReady("Go", (await epicIn("5")).id);
      expect((await builder().next(projectId))?.ticketId).toBe(ticket.id);
    });

    it("GivenAStoryUnderAChildEpic_WhenTheTopLevelEpicsMilestoneIsParked_ThenItIsHeld", async () => {
      await milestone("6", "parked");
      const top = await epicIn("6");
      const child = await epicIn(null, top.id);
      const held = await inReady("Held", child.id);
      expect(await builder().next(projectId)).toBeNull();
      expect(await builds(held.id)).toBe(0);
    });

    // AI-306 follow-up: a child epic already in a lane isn't fetched, so its own parent (the
    // top-level epic) must still be read, or every story under it reads as "can't be read". In
    // Ready it was read by luck (a Ready ticket's parent); In progress and Ready for review weren't.
    for (const lane of ["ready", "in_progress", "ready_for_review"] as const) {
      it(`GivenAChildEpicIn_${lane}_WhenItsStoryIsNext_ThenTheTopLevelEpicIsReadAndItStarts`, async () => {
        await milestone("5", "approved");
        const top = await epicIn("5");
        const child = await epicIn(null, top.id);
        await tracker.updateTicket(
          projectId,
          child.id,
          { stage: { to: lane, forced: true, reason: null } },
          "andy",
        );
        const story = await inReady("Story", child.id);
        expect((await builder().next(projectId))?.ticketId).toBe(story.id);
      });
    }

    it("GivenNestedEpicsWithNoMilestoneAndTheChildEpicInProgress_WhenNext_ThenTheStoryStarts", async () => {
      const top = await epicIn(null);
      const child = await epicIn(null, top.id);
      await tracker.updateTicket(
        projectId,
        child.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        "andy",
      );
      const story = await inReady("Story", child.id);
      expect((await builder(null).next(projectId))?.ticketId).toBe(story.id);
    });

    it("GivenAChildEpicInProgressUnderAParkedMilestone_WhenNext_ThenItsStoryIsHeldAsParked", async () => {
      await milestone("6", "parked");
      const top = await epicIn("6");
      const child = await epicIn(null, top.id);
      await tracker.updateTicket(
        projectId,
        child.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        "andy",
      );
      const held = await inReady("Held", child.id);
      const lines: string[] = [];
      vi.mocked(console.log).mockImplementation((l: unknown) => void lines.push(String(l)));
      expect(await builder().next(projectId)).toBeNull();
      expect(await builds(held.id)).toBe(0);
      expect(lines.some((l) => l.includes("Milestone M6: Things is parked"))).toBe(true);
    });

    it("GivenTicketsWithNoMilestone_WhenNext_ThenTheyStartAsBefore", async () => {
      const underEpic = await inReady("Under", (await epicIn(null)).id);
      expect((await builder(null).next(projectId))?.ticketId).toBe(underEpic.id);
    });

    it("GivenTheMilestoneCantBeRead_WhenNext_ThenItsTicketIsHeld", async () => {
      await milestone("5", "approved");
      const held = await inReady("Held", (await epicIn("5")).id);
      const failing = { get: () => Promise.reject(new Error("unavailable")) };
      expect(await builder(failing).next(projectId)).toBeNull();
      expect(await builder(null).next(projectId)).toBeNull();
      expect(await builds(held.id)).toBe(0);
    });

    it("GivenMilestoneReadsPerDispatch_WhenSeveralTicketsShareOne_ThenItIsReadOnce", async () => {
      await milestone("6", "parked");
      const epic = await epicIn("6");
      for (const title of ["A", "B", "C"]) await inReady(title, epic.id);
      const get = vi.spyOn(milestones, "get");
      const list = vi.spyOn(milestones, "list");
      await builder().next(projectId);
      expect(get).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
    });
  });

  describe("refine", () => {
    const upNext = async (parentId: string | null) => {
      const t = await tracker.createTicket(
        projectId,
        { title: "Idea", type: "feature", parentId },
        "andy",
      );
      return tracker.updateTicket(
        projectId,
        t.id,
        { fields: { upNextRank: "a", upNextAt: new Date(ms).toISOString() } },
        "andy",
      );
    };
    const refiner = () => new RefineDispatcher(tracker, runStore, runs, now, milestones);

    beforeEach(() => tracker.updateProject(projectId, { autoRefine: true }));

    it("GivenAnUpNextTicketInAParkedMilestone_WhenNext_ThenNoRefineStarts", async () => {
      await milestone("6", "parked");
      const held = await upNext((await epicIn("6")).id);
      expect(await refiner().next(projectId)).toBeNull();
      expect(await builds(held.id)).toBe(0);
    });

    it("GivenAnUpNextTicketInAnApprovedMilestone_WhenNext_ThenRefineStarts", async () => {
      await milestone("5", "approved");
      const ticket = await upNext((await epicIn("5")).id);
      expect((await refiner().next(projectId))?.ticketId).toBe(ticket.id);
    });

    it("GivenManyUpNextTicketsUnderAFewEpics_WhenNext_ThenEachEpicAndMilestoneIsReadOnce", async () => {
      await milestone("6", "parked");
      const epics = [await epicIn("6"), await epicIn("6")];
      for (let i = 0; i < 8; i++) await upNext(epics[i % 2]!.id);
      const getTicket = vi.spyOn(tracker, "getTicket");
      const get = vi.spyOn(milestones, "get");
      expect(await refiner().next(projectId)).toBeNull();
      // AI-315: reads grow with the epics, not the tickets; held tickets cost no question reads.
      expect(getTicket).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("GivenNestedEpicsWithNoMilestoneAndTheChildEpicInUpNext_WhenNext_ThenItsStoryIsRefined", async () => {
      const top = await epicIn(null);
      const child = await epicIn(null, top.id);
      const story = await upNext(child.id);
      await tracker.updateTicket(
        projectId,
        child.id,
        { fields: { upNextRank: "b", upNextAt: new Date(ms).toISOString() } },
        "andy",
      );
      expect((await refiner().next(projectId))?.ticketId).toBe(story.id);
    });

    it("GivenAnUpNextTicketWithNoMilestone_WhenNext_ThenRefineStartsAsBefore", async () => {
      const ticket = await upNext(null);
      expect((await refiner().next(projectId))?.ticketId).toBe(ticket.id);
    });
  });

  /** AI-482: milestones in order. */
  describe("milestones in order", () => {
    const setStage = (id: string, stage: Ticket["stage"]) => {
      (tracker as unknown as { tickets: Map<string, Ticket> }).tickets.get(id)!.stage = stage;
    };
    const upNext = async (parentId: string | null) => {
      const t = await tracker.createTicket(
        projectId,
        { title: "Idea", type: "feature", parentId },
        "andy",
      );
      return tracker.updateTicket(
        projectId,
        t.id,
        { fields: { upNextRank: "a", upNextAt: new Date(ms).toISOString() } },
        "andy",
      );
    };
    const refiner = () => new RefineDispatcher(tracker, runStore, runs, now, milestones);

    beforeEach(() => tracker.updateProject(projectId, { milestonesInOrder: true }));

    it("GivenAnEarlierApprovedMilestoneNotDone_WhenNext_ThenTheLaterTicketWaitsAndTheEarlierOneStarts", async () => {
      await milestone("1", "approved");
      await milestone("2", "approved");
      const later = await inReady("Later", (await epicIn("2")).id);
      const first = await inReady("First", (await epicIn("1")).id);
      const run = await builder().next(projectId);
      expect(run?.ticketId).toBe(first.id);
      expect(await builds(later.id)).toBe(0);
    });

    it("GivenOnlyLaterMilestoneTickets_WhenNext_ThenNothingStartsAndTheDecisionSaysMilestoneHeld", async () => {
      await milestone("1", "approved");
      await milestone("2", "approved");
      await epicIn("1");
      const later = await inReady("Later", (await epicIn("2")).id);
      expect(await builder().next(projectId)).toBeNull();
      expect(await builds(later.id)).toBe(0);
      expect(await decision()).toBe("milestone_held");
    });

    it("GivenTheEarlierMilestoneBecomesDone_WhenNext_ThenTheNextMilestonesTicketStarts", async () => {
      await milestone("1", "approved");
      await milestone("2", "approved");
      const epic1 = await epicIn("1");
      const later = await inReady("Later", (await epicIn("2")).id);
      expect(await builder().next(projectId)).toBeNull();
      setStage(epic1.id, "done");
      expect((await builder().next(projectId))?.ticketId).toBe(later.id);
    });

    it("GivenAnEarlierMilestoneParkedOrWithACancelledEpic_WhenNext_ThenItDoesNotHold", async () => {
      await milestone("1", "parked");
      await milestone("2", "approved");
      await milestone("3", "approved");
      await epicIn("1");
      const done = await epicIn("2");
      setStage(done.id, "done");
      setStage((await epicIn("2")).id, "cancelled");
      const ticket = await inReady("Third", (await epicIn("3")).id);
      expect((await builder().next(projectId))?.ticketId).toBe(ticket.id);
    });

    it("GivenAnEarlierApprovedMilestoneWithNoEpics_WhenNext_ThenItHolds", async () => {
      await milestone("1", "approved");
      await milestone("2", "approved");
      const later = await inReady("Later", (await epicIn("2")).id);
      expect(await builder().next(projectId)).toBeNull();
      expect(await builds(later.id)).toBe(0);
    });

    it("GivenAMilestoneListThatCantBeRead_WhenNext_ThenTicketsInMilestonesWaitAndOthersStart", async () => {
      await milestone("2", "approved");
      vi.spyOn(milestones, "list").mockRejectedValue(new Error("down"));
      await inReady("Held", (await epicIn("2")).id);
      const free = await inReady("Free", null);
      expect((await builder().next(projectId))?.ticketId).toBe(free.id);
    });

    it("GivenTheSettingOff_WhenNext_ThenEveryApprovedMilestoneStartsAsBefore", async () => {
      await tracker.updateProject(projectId, { milestonesInOrder: false });
      await milestone("1", "approved");
      await milestone("2", "approved");
      await epicIn("1");
      const later = await inReady("Later", (await epicIn("2")).id);
      const list = vi.spyOn(milestones, "list");
      expect((await builder().next(projectId))?.ticketId).toBe(later.id);
      expect(list).not.toHaveBeenCalled();
    });

    it("GivenAnUpNextTicketInALaterMilestone_WhenRefineNext_ThenItWaitsUntilTheEarlierIsDone", async () => {
      await tracker.updateProject(projectId, { autoRefine: true });
      await milestone("1", "approved");
      await milestone("2", "approved");
      const epic1 = await epicIn("1");
      const later = await upNext((await epicIn("2")).id);
      expect(await refiner().next(projectId)).toBeNull();
      setStage(epic1.id, "done");
      expect((await refiner().next(projectId))?.ticketId).toBe(later.id);
    });
  });
});
