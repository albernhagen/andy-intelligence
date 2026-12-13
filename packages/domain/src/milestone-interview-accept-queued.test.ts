import {
  InMemoryMilestoneStore,
  InMemoryWorkTracker,
  type BriefChat,
  type DraftedTicket,
  type MilestoneInterviewProposal,
  type Project,
  type QueuedCheck,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MILESTONE_ACCEPT_QUEUED_MS,
  MilestoneInterviews,
  milestoneAcceptRunning,
} from "./milestone-interview";
import {
  MILESTONE_ACCEPT_FOLLOW_MS,
  MilestoneInterviewAccepts,
} from "./milestone-interview-accept";
import { MilestoneService } from "./milestone-service";
import { TicketService } from "./tickets";

/** AI-893: Andy's accept returns at once; a queued callback creates the tickets. */

const OWNER = "user:uid-1" as const;
const START = Date.parse("2026-12-13T16:00:00.000Z");
const AT = new Date(START).toISOString();

const story = (title: string): DraftedTicket => ({
  title,
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: `${title}: the work.`,
  acceptanceCriteria: [`When Andy uses ${title}, the system shall answer.`],
  touches: ["apps/web/**"],
  blockedBy: [],
});
const proposal: MilestoneInterviewProposal = {
  summary: "One epic.",
  spec: "## Goal\n\nLog runs.",
  questions: [],
  epics: [
    {
      title: "Log a run",
      outcome: "Andy logs a run.",
      body: "A form and a list.",
      acceptanceCriteria: ["A saved run shows in the list"],
      stories: [story("List runs"), story("Run form")],
    },
  ],
};
const chat: BriefChat = { messages: [], spentMicroUsd: 0, startedAt: AT, updatedAt: AT, rev: "a" };

describe("accepting a milestone interview in the background (AI-893)", () => {
  let now: number;
  let tracker: InMemoryWorkTracker;
  let milestones: MilestoneService;
  let accepts: MilestoneInterviewAccepts;
  let project: Project;
  let milestoneId: string;
  let queued: QueuedCheck[];
  let queueFails: boolean;

  const clock = () => new Date(now);
  const stored = async () => (await tracker.getProject(project.id))!.milestoneInterview;
  const all = () => tracker.listTickets(project.id);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = START;
    queued = [];
    queueFails = false;
    tracker = new InMemoryWorkTracker(clock);
    project = await tracker.createProject({ name: "Trail log", key: "TRL" });
    const tickets = new TicketService(tracker, null, null, clock);
    milestones = new MilestoneService(tracker, new InMemoryMilestoneStore(), null, clock);
    milestoneId = (
      await milestones.create(
        project.id,
        { name: "M1: Log runs", outcome: "Andy logs a run.", status: "approved" },
        OWNER,
      )
    ).id;
    await new MilestoneInterviews(tracker, clock).recordTurn(project.id, milestoneId, null, chat, {
      proposal,
      runId: "run-1",
    });
    const queue = {
      scheduleCheck: async (check: QueuedCheck) => {
        if (queueFails) throw new Error("queue down");
        queued.push(check);
        return "scheduled" as const;
      },
    };
    accepts = new MilestoneInterviewAccepts(tracker, tickets, milestones, clock, queue);
  });

  it("GivenAQueue_WhenAndyAccepts_ThenItReturnsQueued_AndNoTicketExistsYet", async () => {
    const result = await accepts.start(project.id, milestoneId, OWNER);

    expect(result).toEqual({ epics: [], queued: true });
    expect(await all()).toHaveLength(0);
    expect(queued).toEqual([
      { kind: "interview_accept", projectId: project.id, milestoneId, at: AT },
    ]);
    const accept = (await stored())!.accept!;
    expect(accept).toMatchObject({ by: OWNER, queuedAt: AT, leaseUntil: null, ticketIds: [] });
    expect(milestoneAcceptRunning(accept, clock())).toBe(true);
  });

  it("GivenAQueuedAccept_WhenTheCallbackRuns_ThenTheTicketsExistOnce_AndTheInterviewIsGone", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    // A fresh claim never scans the project for half-made tickets (AI-895 reads).
    const scan = vi.spyOn(tracker, "listTickets");

    expect(await accepts.finish(project.id, milestoneId)).toBe("accepted");
    expect(scan).not.toHaveBeenCalled();
    scan.mockRestore();
    const made = await all();
    expect(made.map((t) => t.title).sort()).toEqual(["List runs", "Log a run", "Run form"]);
    expect(made.every((t) => t.createdAt >= AT)).toBe(true);
    expect(await stored()).toBeNull();
    expect((await milestones.list(project.id))[0]!.spec).toBe("## Goal\n\nLog runs.");

    // A second delivery finds nothing to do.
    expect(await accepts.finish(project.id, milestoneId)).toBe("nothing");
    expect(await all()).toHaveLength(3);
  });

  it("GivenAQueuedAccept_WhenAndyAcceptsAgain_ThenRefusedUntilItHasRunLongEnoughToCountAsStopped", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    await expect(accepts.start(project.id, milestoneId, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
      message: expect.stringMatching(/being accepted/),
    });

    now = START + MILESTONE_ACCEPT_QUEUED_MS + 1;
    expect(milestoneAcceptRunning((await stored())!.accept, clock())).toBe(false);
    expect(await accepts.start(project.id, milestoneId, OWNER)).toMatchObject({ queued: true });
    expect(queued).toHaveLength(2);
  });

  it("GivenTheQueueFails_WhenAndyAccepts_ThenItAcceptsInline", async () => {
    queueFails = true;
    const result = await accepts.start(project.id, milestoneId, OWNER);

    expect(result.queued).toBe(false);
    expect(result.epics.map((e) => e.title)).toEqual(["Log a run"]);
    expect(await all()).toHaveLength(3);
    expect(await stored()).toBeNull();
  });

  it("GivenNoQueue_WhenAndyAccepts_ThenItAcceptsInline", async () => {
    const inline = new MilestoneInterviewAccepts(
      tracker,
      new TicketService(tracker, null, null, clock),
      milestones,
      clock,
    );
    expect((await inline.start(project.id, milestoneId, OWNER)).queued).toBe(false);
    expect(await all()).toHaveLength(3);
  });

  it("GivenTheMilestoneWasParkedSinceTheClick_WhenTheCallbackRuns_ThenRefused_AndNothingIsCreated", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    await milestones.update(project.id, milestoneId, { status: "parked" }, OWNER);

    expect(await accepts.finish(project.id, milestoneId)).toBe("refused");
    expect(await all()).toHaveLength(0);
    expect((await stored())!.accept).not.toBeNull();
  });

  it("GivenAWorkerHoldsTheLease_WhenTheCallbackRuns_ThenItLeavesItAlone", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    const interview = (await stored())!;
    const leaseUntil = new Date(START + 60_000).toISOString();
    await tracker.updateProject(project.id, {
      milestoneInterview: { ...interview, accept: { ...interview.accept!, leaseUntil } },
    });
    expect(await accepts.finish(project.id, milestoneId)).toBe("running");
    expect(await all()).toHaveLength(0);
    // It looks again once that lease runs out, so a lease a failed attempt couldn't free never
    // strands the accept.
    expect(queued.at(-1)).toMatchObject({ kind: "interview_accept", milestoneId });
    expect(Date.parse(queued.at(-1)!.at)).toBeGreaterThan(Date.parse(leaseUntil));
  });

  it("GivenTheCallbackFailsAndCantFreeItsLease_ThenALaterCallbackFinishesIt", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    const update = tracker.updateProject.bind(tracker);
    let failing = true;
    // Every write fails after the claim: the ticket record and the lease free alike.
    const spy = vi.spyOn(tracker, "updateProject").mockImplementation(async (...args) => {
      const [, patch] = args;
      if (failing && patch.milestoneInterview?.accept?.ticketIds.length) {
        throw new Error("firestore unavailable");
      }
      if (
        failing &&
        patch.milestoneInterview?.accept?.leaseUntil === null &&
        !patch.milestoneInterview.accept.queuedAt
      ) {
        throw new Error("firestore unavailable");
      }
      return update(...args);
    });
    await expect(accepts.finish(project.id, milestoneId)).rejects.toThrow(/unavailable/);
    const retry = queued.at(-1)!;
    expect(retry.kind).toBe("interview_accept");

    failing = false;
    spy.mockRestore();
    expect(await accepts.finish(project.id, milestoneId)).toBe("running");
    now = Date.parse(retry.at);
    expect(await accepts.finish(project.id, milestoneId)).toBe("accepted");
    expect(await all()).toHaveLength(3);
    expect(await stored()).toBeNull();
  });

  it("GivenAnAcceptOlderThanTheFollowWindow_WhenHeld_ThenNoMoreCallbacksAreQueued", async () => {
    await accepts.start(project.id, milestoneId, OWNER);
    const interview = (await stored())!;
    now = START + MILESTONE_ACCEPT_FOLLOW_MS + 1;
    const leaseUntil = new Date(now + 60_000).toISOString();
    await tracker.updateProject(project.id, {
      milestoneInterview: { ...interview, accept: { ...interview.accept!, leaseUntil } },
    });
    const before = queued.length;
    expect(await accepts.finish(project.id, milestoneId)).toBe("running");
    expect(queued).toHaveLength(before);
  });
});
