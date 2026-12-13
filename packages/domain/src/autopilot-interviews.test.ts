import {
  InMemoryAutopilotLog,
  InMemoryMilestoneStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type BriefChat,
  type DraftedTicket,
  type MilestoneInterviewProposal,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS, Autopilot } from "./autopilot";
import { AUTOPILOT_DRAFT_GRACE_MS } from "./autopilot-drafts";
import { AutopilotInterviews, interviewChoice, type InterviewFacts } from "./autopilot-interviews";
import { whyContext, whyYouReason } from "./autopilot-why";
import { MilestoneInterviews } from "./milestone-interview";
import { MilestoneInterviewAccepts } from "./milestone-interview-accept";
import { MilestoneService } from "./milestone-service";
import { AUTOPILOT_ACTIONS, AUTOPILOT_ACTOR, can } from "./permissions";
import { TicketService } from "./tickets";

/** AI-758: Autopilot accepts complete milestone interviews, and Undo puts them back. */

const OWNER = "user:u1";
const DRAFTED = new Date("2026-12-10T06:00:00.000Z");
const AFTER = new Date(DRAFTED.getTime() + AUTOPILOT_DRAFT_GRACE_MS + 1000);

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
const decision = (question: string, required: boolean) => ({
  question,
  required,
  context: "The milestone logs runs.",
  options: [
    { label: "Yes", consequence: "Adds an epic." },
    { label: "No", consequence: "Keeps it small." },
  ],
  recommendation: { answer: "No", reason: "Smaller first slice." },
});
const proposal: MilestoneInterviewProposal = {
  summary: "Two epics.",
  spec: "## Goal\n\nLog runs.",
  questions: [decision("Weekly email?", false)],
  epics: [
    {
      title: "Log a run",
      outcome: "Andy logs a run.",
      body: "A form and a list.",
      acceptanceCriteria: ["A saved run shows in the list"],
      stories: [story("List runs"), story("Run form")],
    },
    {
      title: "Weekly email",
      outcome: "Andy gets Monday's totals.",
      body: "Send the totals.",
      acceptanceCriteria: ["An email goes out on Monday"],
      stories: [story("Totals query")],
    },
  ],
};
const chat = (): BriefChat => ({
  messages: [],
  spentMicroUsd: 0,
  startedAt: DRAFTED.toISOString(),
  updatedAt: DRAFTED.toISOString(),
  rev: "a",
});

const facts = (over: Partial<InterviewFacts> = {}): InterviewFacts => ({
  milestoneId: "m1",
  draftedAt: DRAFTED.toISOString(),
  epics: 2,
  requiredOpen: 0,
  answered: 0,
  problem: null,
  optionalOpen: [{ question: "Weekly email?", recommended: "No" }],
  ...over,
});
const ctx = { enabled: true, undone: new Set<string>(), lastDay: 0, now: AFTER };

describe("interviewChoice", () => {
  it("GivenACompleteDraftAfterTheGracePeriod_WhenChosen_ThenItAcceptsTakingEachRecommendation", () => {
    expect(interviewChoice(facts(), ctx)).toEqual({
      act: true,
      kind: "accept_interview",
      reason:
        'Accepted its 2 drafted epics after 6 hours with no required question open, taking the recommendation on: "Weekly email?" → No.',
    });
  });

  it("GivenTheGracePeriodRuns_WhenChosen_ThenNull", () => {
    expect(interviewChoice(facts(), { ...ctx, now: DRAFTED })).toBeNull();
  });

  it.each([
    ["off", facts(), { ...ctx, enabled: false }],
    ["undone", facts(), { ...ctx, undone: new Set(["m1"]) }],
    ["required_question", facts({ requiredOpen: 1 }), ctx],
    ["answers_pending", facts({ answered: 1 }), ctx],
    ["cant_accept", facts({ epics: 0 }), ctx],
    ["cant_accept", facts({ problem: "the milestone isn't approved" }), ctx],
    ["daily_cap", facts(), { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
  ] as const)("GivenItIsAndys_When%s_ThenItAsksWithThatReason", (why, f, c) => {
    expect(interviewChoice(f, c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });

  it("GivenAnInterviewRow_WhenWhyYouIsRead_ThenItFollowsTheSameRule", () => {
    const row = {
      milestoneId: "m1",
      draftedAt: DRAFTED.toISOString(),
      epics: 2,
      requiredOpen: 0,
      answered: 0,
    };
    const on = whyContext(true, null, AFTER);
    expect(whyYouReason({ type: "interview", interview: row }, on)).toBe("next_pass");
    expect(
      whyYouReason({ type: "interview", interview: row }, whyContext(true, null, DRAFTED)),
    ).toBe("in_grace");
    expect(whyYouReason({ type: "interview", interview: { ...row, requiredOpen: 1 } }, on)).toBe(
      "required_question",
    );
  });

  it("GivenAutopilot_WhenItsActionsAreRead_ThenItMayAcceptInterviewsButNotChangeMilestones", () => {
    expect(can(AUTOPILOT_ACTOR, "accept_interview", "ai")).toBe(true);
    expect(AUTOPILOT_ACTIONS.has("change_milestones")).toBe(false);
  });
});

describe("AutopilotInterviews", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let log: InMemoryAutopilotLog;
  let queue: InMemoryWatchdogQueue;
  let tickets: TicketService;
  let milestones: MilestoneService;
  let interviews: MilestoneInterviews;
  let accepts: MilestoneInterviewAccepts;
  let auto: AutopilotInterviews;
  let autopilot: Autopilot;
  let project: Project;
  let milestoneId: string;

  const stored = async () => (await tracker.getProject(project.id))!;
  const made = () => tracker.listTickets(project.id);
  const milestone = async () =>
    (await milestones.list(project.id)).find((m) => m.id === milestoneId)!;
  const draft = (p: MilestoneInterviewProposal = proposal) =>
    interviews.recordTurn(project.id, milestoneId, null, chat(), { proposal: p, runId: "run-1" });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = DRAFTED;
    const clock = () => now;
    tracker = new InMemoryWorkTracker(clock);
    log = new InMemoryAutopilotLog();
    queue = new InMemoryWatchdogQueue();
    project = await tracker.createProject({ name: "Trail log", key: "TRL", repos: ["a/b"] });
    tickets = new TicketService(tracker, null, null, clock);
    milestones = new MilestoneService(tracker, new InMemoryMilestoneStore(), null, clock);
    milestoneId = (
      await milestones.create(
        project.id,
        { name: "M1: Log runs", outcome: "Andy logs a run.", status: "approved" },
        OWNER,
      )
    ).id;
    let ids = 0;
    accepts = new MilestoneInterviewAccepts(tracker, tickets, milestones, clock);
    interviews = new MilestoneInterviews(tracker, clock, (p, m) => auto.schedule(p, m));
    auto = new AutopilotInterviews(
      tracker,
      log,
      milestones,
      accepts,
      tickets,
      queue,
      clock,
      () => `a${++ids}`,
    );
    autopilot = new Autopilot(tracker, log, null as never, null as never, null, clock);
    autopilot.onInterviewUndo((p, a, actor) => auto.putBack(p, a, actor));
  });

  it("GivenANewDraft_WhenStored_ThenItsCheckIsQueuedAtTheGraceEnd", async () => {
    await draft();
    expect([...queue.queued.values()]).toEqual([
      {
        kind: "autopilot_interview",
        projectId: project.id,
        milestoneId,
        at: new Date(DRAFTED.getTime() + AUTOPILOT_DRAFT_GRACE_MS).toISOString(),
      },
    ]);
  });

  it("GivenTheGracePeriodRuns_WhenChecked_ThenEarlyAndNothingChanges", async () => {
    await draft();
    expect(await auto.check(project.id, milestoneId)).toBe("early");
    expect(await auto.pass(project.id)).toEqual([]);
    expect(await made()).toEqual([]);
  });

  it("GivenACompleteDraft_WhenTheCheckArrivesAfterTheGrace_ThenItAcceptsLogsAndKeepsACopy", async () => {
    await draft();
    now = AFTER;

    expect(await auto.check(project.id, milestoneId)).toBe("accepted");

    const titles = (await made()).map((t) => t.title).sort();
    expect(titles).toEqual(["List runs", "Log a run", "Run form", "Totals query", "Weekly email"]);
    const p = await stored();
    expect(p.milestoneInterview).toBeNull();
    expect(p.autopilotInterview?.interview.milestoneId).toBe(milestoneId);
    expect(p.autopilotInterview?.interview.accept?.ticketIds).toHaveLength(5);
    expect(p.autopilotInterview?.before).toEqual({ spec: null, settled: null });
    expect((await milestone()).spec).toBe(proposal.spec);
    const [action] = (await log.get(project.id))!.actions;
    expect(action).toMatchObject({
      kind: "accept_interview",
      subject: { type: "milestone_interview", id: milestoneId, title: "M1: Log runs" },
    });
    // Once per draft.
    expect(await auto.pass(project.id)).toEqual([]);
  });

  it("GivenAndysAccept_WhenItFinishes_ThenNoCopyIsKept", async () => {
    await draft();
    await accepts.accept(project.id, milestoneId, OWNER);
    expect((await stored()).autopilotInterview).toBeNull();
  });

  it.each([
    ["a required question is open", { ...proposal, questions: [decision("Pace?", true)] }],
    ["the draft has no epics", { ...proposal, epics: [] }],
  ])("GivenItIsAndys_When%s_ThenItIsLeft", async (_, p) => {
    await draft(p);
    now = AFTER;
    expect(await auto.check(project.id, milestoneId)).toBe("left");
    expect(await made()).toEqual([]);
  });

  it("GivenAndyAnsweredAQuestion_WhenPassedAfterTheGrace_ThenItWaitsForTheRedraft", async () => {
    await draft({
      ...proposal,
      questions: [decision("Weekly email?", false), decision("Pace?", false)],
    });
    await interviews.recordAnswer(project.id, milestoneId, OWNER, {
      index: 0,
      answer: "Yes",
      via: "ui",
    });
    now = AFTER;
    expect(await auto.pass(project.id)).toEqual([]);
  });

  it("GivenAutopilotOffOrPaused_WhenPassed_ThenNothingIsAccepted", async () => {
    await draft();
    now = AFTER;
    await tracker.updateProject(project.id, { autopilot: false });
    expect(await auto.check(project.id, milestoneId)).toBe("left");
    await tracker.updateProject(project.id, { autopilot: true, paused: true });
    expect(await auto.pass(project.id)).toEqual([]);
  });

  it("GivenAnAccept_WhenAndyUndoesIt_ThenTicketsAreCancelledAndTheInterviewWaitsAgain", async () => {
    await milestones.update(project.id, milestoneId, { spec: "Old spec." }, OWNER);
    await draft();
    now = AFTER;
    const [action] = await auto.pass(project.id);

    await autopilot.undo(project.id, action!.id, OWNER);

    expect((await made()).map((t) => [t.stage, t.archived])).toEqual(
      Array.from({ length: 5 }, () => ["cancelled", true]),
    );
    const p = await stored();
    expect(p.autopilotInterview).toBeNull();
    expect(p.milestoneInterview).toMatchObject({ milestoneId, accept: null });
    expect(p.milestoneInterview?.draft?.proposal.epics).toHaveLength(2);
    expect((await milestone()).spec).toBe("Old spec.");
    // Undone: Autopilot leaves this milestone's interview to Andy from then on.
    expect(await auto.pass(project.id)).toEqual([]);
  });

  it("GivenAndyAcceptedALaterInterviewOnTheMilestone_WhenTheOlderAcceptIsUndone_ThenRefusedAndHisSpecStays", async () => {
    await draft();
    now = AFTER;
    const [action] = await auto.pass(project.id);
    await interviews.recordTurn(project.id, milestoneId, null, chat(), {
      proposal: { ...proposal, spec: "Andy's spec." },
      runId: "run-2",
    });
    await accepts.accept(project.id, milestoneId, OWNER);
    expect((await stored()).autopilotInterview).toBeNull();

    await expect(autopilot.undo(project.id, action!.id, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
      message: /saved interview is gone/,
    });
    expect((await milestone()).spec).toBe("Andy's spec.");
  });

  it("GivenACreatedStoryStartedBuilding_WhenUndone_ThenRefusedAndNothingChanges", async () => {
    await draft();
    now = AFTER;
    const [action] = await auto.pass(project.id);
    const first = (await made()).find((t) => t.type !== "epic")!;
    await tracker.updateTicket(
      project.id,
      first.id,
      { stage: { to: "in_progress", forced: true, reason: null } },
      OWNER,
    );

    await expect(autopilot.undo(project.id, action!.id, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect((await stored()).autopilotInterview).not.toBeNull();
    expect((await log.get(project.id))!.actions[0]?.undoneAt).toBeNull();
  });

  it("GivenAnotherInterviewUnderWay_WhenUndone_ThenRefusedAndTheCopyStays", async () => {
    await draft();
    now = AFTER;
    const [action] = await auto.pass(project.id);
    const other = await milestones.create(
      project.id,
      { name: "M2: Share runs", outcome: "Andy shares a run.", status: "approved" },
      OWNER,
    );
    await interviews.recordTurn(project.id, other.id, null, chat(), null);

    await expect(autopilot.undo(project.id, action!.id, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
      message: /another interview is under way/,
    });
    expect((await stored()).autopilotInterview).not.toBeNull();
    expect((await made()).every((t) => t.stage !== "cancelled")).toBe(true);
  });

  it("GivenAnAcceptThatFailsPartWay_WhenUndone_ThenItsTicketsAreCancelledAndTheDraftWaits", async () => {
    await draft();
    now = AFTER;
    vi.spyOn(milestones, "update").mockRejectedValueOnce(new Error("boom"));
    expect(await auto.pass(project.id)).toEqual([]);
    const [action] = (await log.get(project.id))!.actions;
    expect(action?.kind).toBe("accept_interview");
    expect((await stored()).milestoneInterview?.accept?.actionId).toBe(action!.id);

    await autopilot.undo(project.id, action!.id, OWNER);

    expect((await made()).every((t) => t.stage === "cancelled" && t.archived)).toBe(true);
    expect((await stored()).milestoneInterview?.accept).toBeNull();
  });

  it("GivenAnAcceptThatFailsBeforeAnyTicket_WhenPassed_ThenTheSlotIsGivenBack", async () => {
    await draft();
    now = AFTER;
    vi.spyOn(accepts, "accept").mockRejectedValueOnce(new Error("boom"));
    expect(await auto.pass(project.id)).toEqual([]);
    expect((await log.get(project.id))?.actions ?? []).toEqual([]);
  });
});
