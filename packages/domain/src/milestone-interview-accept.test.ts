import {
  InMemoryMilestoneStore,
  InMemoryWorkTracker,
  MILESTONE_INTERVIEW_LIMITS,
  type BriefChat,
  type DraftedTicket,
  type MilestoneInterviewProposal,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MilestoneInterviews } from "./milestone-interview";
import {
  MILESTONE_ACCEPT_LEASE_MS,
  MilestoneInterviewAccepts,
  milestoneInterviewAcceptProblem,
} from "./milestone-interview-accept";
import { MilestoneService } from "./milestone-service";
import { TicketService } from "./tickets";

/** AI-452: accepting a milestone interview creates its epics and stories once. */

const OWNER = "user:uid-1" as const;
const START = Date.parse("2026-12-01T12:00:00.000Z");
const AT = new Date(START).toISOString();

const story = (title: string, over: Partial<DraftedTicket> = {}): DraftedTicket => ({
  title,
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: `${title}: the work.`,
  acceptanceCriteria: [`When Andy uses ${title}, the system shall answer.`],
  touches: ["apps/web/**"],
  blockedBy: [],
  ...over,
});
const proposal: MilestoneInterviewProposal = {
  summary: "Two epics.",
  spec: "## Goal\n\nLog runs.",
  questions: [],
  epics: [
    {
      title: "Log a run",
      outcome: "Andy logs a run.",
      body: "A form and a list.",
      acceptanceCriteria: ["A saved run shows in the list"],
      stories: [story("List runs", { blockedBy: [1] }), story("Run form", { size: "M" })],
    },
    {
      title: "Weekly email",
      outcome: "Andy gets Monday's totals.",
      body: "Send the totals.",
      acceptanceCriteria: ["An email goes out on Monday"],
      stories: [story("Totals query", { type: "chore" })],
    },
  ],
};
const chat = (rev = "a"): BriefChat => ({
  messages: [],
  spentMicroUsd: 0,
  startedAt: AT,
  updatedAt: AT,
  rev,
});

describe("accepting a milestone interview (AI-452)", () => {
  let now: number;
  let tracker: InMemoryWorkTracker;
  let tickets: TicketService;
  let milestones: MilestoneService;
  let interviews: MilestoneInterviews;
  let accepts: MilestoneInterviewAccepts;
  let project: Project;
  let milestoneId: string;

  const clock = () => new Date(now);
  const draft = (p: MilestoneInterviewProposal | null = proposal, rev = "a") =>
    interviews.recordTurn(
      project.id,
      milestoneId,
      null,
      chat(rev),
      p ? { proposal: p, runId: "run-1" } : null,
    );
  const stored = async () => (await tracker.getProject(project.id))!.milestoneInterview;
  const all = () => tracker.listTickets(project.id);
  const refusal = (p: Promise<unknown>, why: RegExp) =>
    expect(p).rejects.toMatchObject({ name: "DomainError", code: "not_acceptable", message: why });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = START;
    tracker = new InMemoryWorkTracker(clock);
    project = await tracker.createProject({ name: "Trail log", key: "TRL" });
    tickets = new TicketService(tracker, null, null, clock);
    milestones = new MilestoneService(tracker, new InMemoryMilestoneStore(), null, clock);
    milestoneId = (
      await milestones.create(
        project.id,
        { name: "M1: Log runs", outcome: "Andy logs a run.", status: "approved" },
        OWNER,
      )
    ).id;
    interviews = new MilestoneInterviews(tracker, clock);
    accepts = new MilestoneInterviewAccepts(tracker, tickets, milestones, clock);
  });

  it("GivenAProposal_WhenAccepted_ThenEpicsAndStoriesExistOnTheMilestone_AndTheInterviewIsGone", async () => {
    await draft();
    const result = await accepts.accept(project.id, milestoneId, OWNER);

    expect(result.epics.map((e) => [e.title, e.stories.map((s) => s.title)])).toEqual([
      ["Log a run", ["List runs", "Run form"]],
      ["Weekly email", ["Totals query"]],
    ]);
    const made = await all();
    expect(made).toHaveLength(5);
    const epic = made.find((t) => t.title === "Log a run")!;
    expect(epic).toMatchObject({
      type: "epic",
      milestoneId,
      outcome: "Andy logs a run.",
      body: "A form and a list.",
      acceptanceCriteria: ["A saved run shows in the list"],
      stage: "backlog",
    });
    const form = made.find((t) => t.title === "Run form")!;
    expect(form).toMatchObject({
      type: "feature",
      parentId: epic.id,
      size: "M",
      sizeReason: "One form.",
      touches: ["apps/web/**"],
      // AI-639: it meets the Definition of Ready, so it goes straight to Ready for auto-build.
      stage: "ready",
    });
    expect(made.find((t) => t.title === "List runs")!.blockedBy).toEqual([form.key]);
    expect(made.find((t) => t.title === "Totals query")!.type).toBe("chore");
    expect((await milestones.list(project.id))[0]!.spec).toBe("## Goal\n\nLog runs.");
    expect(await stored()).toBeNull();
  });

  it("GivenStoriesWithAndWithoutTheDefinitionOfReady_WhenAccepted_ThenReadyOnesGoToReady_AndTheRestToUpNext", async () => {
    // AI-639: approved stories go on to build; one refine must fix goes to Up next instead.
    await draft({
      ...proposal,
      epics: [
        {
          ...proposal.epics[0]!,
          stories: [
            story("List runs"),
            story("Run form", { acceptanceCriteria: ["A saved run shows in the list"] }),
          ],
        },
      ],
    });
    await accepts.accept(project.id, milestoneId, OWNER);

    const made = await all();
    const at = (title: string) => made.find((t) => t.title === title)!;
    expect([at("List runs").stage, at("List runs").upNextRank]).toEqual(["ready", null]);
    expect(at("Run form").stage).toBe("backlog");
    expect(at("Run form").upNextRank).not.toBeNull();
    expect(at("Log a run")).toMatchObject({ type: "epic", stage: "backlog", upNextRank: null });
  });

  it("GivenAnAcceptedInterview_WhenAcceptedAgain_ThenRefusedAndNothingIsCreatedTwice", async () => {
    await draft();
    await accepts.accept(project.id, milestoneId, OWNER);
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /no interview to accept/);
    expect(await all()).toHaveLength(5);
  });

  it("GivenTwoAcceptsAtOnce_ThenOneRuns_AndTheTicketsExistOnce", async () => {
    await draft();
    const both = await Promise.allSettled([
      accepts.accept(project.id, milestoneId, OWNER),
      accepts.accept(project.id, milestoneId, OWNER),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await all()).toHaveLength(5);
  });

  it("GivenAnotherInstanceHoldsTheAccept_ThenRefusedUntilItsLeaseRunsOut", async () => {
    await draft();
    const interview = (await stored())!;
    const leaseUntil = new Date(START + MILESTONE_ACCEPT_LEASE_MS).toISOString();
    await tracker.updateProject(project.id, {
      milestoneInterview: {
        ...interview,
        accept: { by: OWNER, startedAt: AT, leaseUntil, ticketIds: [] },
      },
    });
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /being accepted/);
    await refusal(interviews.clear(project.id, milestoneId, OWNER), /being accepted/);
    expect(await all()).toHaveLength(0);

    now = START + MILESTONE_ACCEPT_LEASE_MS + 1;
    await accepts.accept(project.id, milestoneId, OWNER);
    expect(await all()).toHaveLength(5);
  });

  it("GivenTheClaimIsLostToAnotherWrite_ThenRefusedAndNothingIsCreated", async () => {
    await draft();
    const update = tracker.updateProject.bind(tracker);
    vi.spyOn(tracker, "updateProject").mockImplementationOnce(async (id, patch, ifCurrent) => {
      // Another instance's turn lands between this accept's read and its claim.
      await update(id, { milestoneInterview: { ...(await stored())!, chat: chat("b") } });
      return update(id, patch, ifCurrent);
    });
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /changed just now/);
    expect(await all()).toHaveLength(0);
    expect((await stored())!.accept).toBeNull();
  });

  it("GivenNothingToAccept_ThenRefusedWithWhy_NothingCreated_AndTheDraftKept", async () => {
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /no interview to accept/);
    await draft(null);
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /no proposal to accept yet/);
    await interviews.clear(project.id, milestoneId, OWNER);

    await draft({ ...proposal, epics: [] });
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /no epics yet/);
    expect((await stored())!.draft).not.toBeNull();
    await interviews.clear(project.id, milestoneId, OWNER);

    await draft();
    await milestones.update(project.id, milestoneId, { status: "parked" }, OWNER);
    await refusal(accepts.accept(project.id, milestoneId, OWNER), /only an approved milestone/);
    expect(await all()).toHaveLength(0);
    expect((await stored())!.draft!.proposal).toEqual(proposal);
    expect((await stored())!.accept).toBeNull();

    await expect(accepts.accept(project.id, milestoneId, "agent:r1")).rejects.toThrow();
    await expect(accepts.accept("nope", milestoneId, OWNER)).rejects.toThrow(/not found/);
  });

  it("GivenAProposalPastACapOrWithABadField_ThenTheProblemNamesIt", () => {
    const epic = proposal.epics[0]!;
    expect(milestoneInterviewAcceptProblem(proposal)).toBeNull();
    expect(milestoneInterviewAcceptProblem(null)).toMatch(/no proposal/);
    const many = Array.from({ length: MILESTONE_INTERVIEW_LIMITS.epics + 1 }, () => epic);
    expect(milestoneInterviewAcceptProblem({ ...proposal, epics: many })).toMatch(/at most 6/);
    const stories = Array.from({ length: MILESTONE_INTERVIEW_LIMITS.stories + 1 }, (_, i) =>
      story(`S${i}`),
    );
    expect(milestoneInterviewAcceptProblem({ ...proposal, epics: [{ ...epic, stories }] })).toMatch(
      /epic 1 has 7 tickets/,
    );
    const bad = { ...epic, stories: [epic.stories[1]!, story("")] };
    expect(milestoneInterviewAcceptProblem({ ...proposal, epics: [epic, bad] })).toMatch(
      /epic 2, ticket 2 \(""\) can't be created: its title/,
    );
  });

  it("GivenAFailurePartWay_WhenAcceptedAgain_ThenItCarriesOnAndCreatesNoneTwice", async () => {
    await draft();
    const create = tickets.create.bind(tickets);
    let calls = 0;
    vi.spyOn(tickets, "create").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 3) throw new Error("store down");
      return create(...args);
    });
    await expect(accepts.accept(project.id, milestoneId, OWNER)).rejects.toThrow("store down");
    expect(await all()).toHaveLength(2);
    const stopped = (await stored())!;
    expect(stopped.accept).toMatchObject({ by: OWNER, leaseUntil: null });
    expect(stopped.accept!.ticketIds).toHaveLength(2);
    // A stopped accept refuses new messages' writes: the draft it creates from can't move.
    expect(
      (await interviews.recordTurn(project.id, milestoneId, "a", chat("b"), null)).stored,
    ).toBe(false);

    const result = await accepts.accept(project.id, milestoneId, OWNER);
    expect(result.epics.map((e) => e.stories.length)).toEqual([2, 1]);
    const made = await all();
    expect(made.map((t) => t.title).sort()).toEqual(
      ["List runs", "Log a run", "Run form", "Totals query", "Weekly email"].sort(),
    );
    expect(made.filter((t) => t.type === "epic").every((t) => t.milestoneId === milestoneId)).toBe(
      true,
    );
    expect(await stored()).toBeNull();
  });

  it("GivenATicketCreatedButNotRecorded_WhenAcceptedAgain_ThenItIsAdoptedNotCreatedAgain", async () => {
    await draft();
    // An older ticket with an epic's title and body is never adopted.
    await tickets.create(
      project.id,
      { type: "epic", title: "Weekly email", body: "Send the totals." },
      OWNER,
    );
    now = START + 1_000;
    const update = tracker.updateProject.bind(tracker);
    let writes = 0;
    const spy = vi.spyOn(tracker, "updateProject").mockImplementation(async (...args) => {
      writes += 1;
      // Writes: 1 the claim, 2 the first epic's record, 3 the first story's record (lost).
      if (writes === 3) throw new Error("write lost");
      return update(...args);
    });
    await expect(accepts.accept(project.id, milestoneId, OWNER)).rejects.toThrow("write lost");
    spy.mockRestore();
    expect((await stored())!.accept!.ticketIds).toHaveLength(1);
    expect(await all()).toHaveLength(3);

    now = START + 2_000;
    await accepts.accept(project.id, milestoneId, OWNER);
    const made = await all();
    expect(made).toHaveLength(6);
    expect(made.filter((t) => t.title === "List runs")).toHaveLength(1);
    expect(made.filter((t) => t.title === "Weekly email")).toHaveLength(2);
  });

  it("GivenAStoppedAccept_WhenStartedOver_ThenTheInterviewGoesAndItsTicketsStayOnTheMilestone", async () => {
    await draft();
    const create = tickets.create.bind(tickets);
    let calls = 0;
    vi.spyOn(tickets, "create").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 3) throw new Error("store down");
      return create(...args);
    });
    await expect(accepts.accept(project.id, milestoneId, OWNER)).rejects.toThrow("store down");
    await interviews.clear(project.id, milestoneId, OWNER);
    expect(await stored()).toBeNull();
    const made = await all();
    expect(made.map((t) => t.title).sort()).toEqual(["List runs", "Log a run"]);
    const epic = made.find((t) => t.type === "epic")!;
    expect(epic.milestoneId).toBe(milestoneId);
    expect(made.find((t) => t.title === "List runs")!.parentId).toBe(epic.id);
  });
});
