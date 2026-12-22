import {
  InMemoryAutopilotLog,
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type DraftedTicket,
  type EpicBreakdown,
  type EpicBreakdownProposal,
  type Project,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS, Autopilot } from "./autopilot";
import {
  AUTOPILOT_DRAFT_GRACE_MS,
  AutopilotDrafts,
  breakdownChoice,
  type DraftQuestionState,
} from "./autopilot-drafts";
import { AutopilotTasks } from "./autopilot-tasks";
import { EpicBreakdownService } from "./epic-breakdown";
import { MilestoneService } from "./milestone-service";
import { AUTOPILOT_ACTIONS, AUTOPILOT_ACTOR, can } from "./permissions";
import { TicketService } from "./tickets";

const OWNER = "user:u1";
const PROPOSED = new Date("2026-12-10T06:00:00.000Z");
const AFTER = new Date(PROPOSED.getTime() + AUTOPILOT_DRAFT_GRACE_MS + 1000);

const drafted = (over: Partial<DraftedTicket> = {}): DraftedTicket => ({
  title: "Log a run",
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: "A form that saves a run.",
  acceptanceCriteria: ["When Andy saves a run, the system shall list it."],
  touches: ["apps/web/**"],
  blockedBy: [],
  ...over,
});
const decision = (q: string, required: boolean) => ({
  question: q,
  required,
  context: "The epic logs runs. This changes two tickets.",
  options: [
    { label: "Yes", consequence: "Adds a ticket." },
    { label: "No", consequence: "Keeps it small." },
  ],
  recommendation: { answer: "No", reason: "Smaller first slice." },
});
const proposal: EpicBreakdownProposal = {
  summary: "Form first, then the list.",
  tickets: [drafted({ title: "List runs", body: "The list." }), drafted()],
  questions: [decision("Show pace?", false)],
};

const none: DraftQuestionState = { requiredOpen: 0, optionalOpen: [] };
const oneRequired: DraftQuestionState = { requiredOpen: 1, optionalOpen: [] };
const ctx = { enabled: true, undone: new Set<string>(), lastDay: 0, now: AFTER };
const waiting = (over: Partial<EpicBreakdown> = {}) =>
  ({
    epicId: "e1",
    status: "proposed",
    proposedAt: PROPOSED.toISOString(),
    proposal,
    ...over,
  }) as EpicBreakdown;

describe("breakdownChoice", () => {
  it("GivenNoRequiredQuestionAfterTheGracePeriod_WhenChosen_ThenItApprovesTakingEachRecommendation", () => {
    expect(
      breakdownChoice(
        waiting(),
        { requiredOpen: 0, optionalOpen: [{ question: "Show pace?", recommended: "No" }] },
        ctx,
      ),
    ).toEqual({
      act: true,
      kind: "approve_breakdown",
      reason:
        'Approved its 2 drafted tickets after 6 hours with no required question open, taking the recommendation on: "Show pace?" → No.',
    });
  });

  it.each([
    ["the grace period runs", waiting(), none, { ...ctx, now: PROPOSED }],
    ["it isn't waiting", waiting({ status: "approved" }), none, ctx],
  ])("GivenNothingToDecide_When%s_ThenNull", (_, b, q, c) => {
    expect(breakdownChoice(b, q, c)).toBeNull();
  });

  it.each([
    ["off", waiting(), none, { ...ctx, enabled: false }],
    ["undone", waiting(), none, { ...ctx, undone: new Set(["e1"]) }],
    ["required_question", waiting(), oneRequired, ctx],
    [
      "adds_epics",
      waiting({ proposal: { ...proposal, split: [{ title: "More", outcome: "More runs." }] } }),
      none,
      ctx,
    ],
    ["daily_cap", waiting(), none, { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
    [
      "replaces_tickets",
      waiting({
        proposal: {
          ...proposal,
          questions: [
            decision(
              "Should the earlier rough tickets AI-737 to AI-741 be closed as replaced?",
              false,
            ),
          ],
        },
      }),
      none,
      ctx,
    ],
  ] as const)("GivenItIsAndys_When%s_ThenItAsksWithThatReason", (why, b, q, c) => {
    expect(breakdownChoice(b, q, c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });

  it.each([
    "Should the earlier rough tickets AI-737 to AI-741 be closed as replaced?",
    "Do these tickets duplicate the open epic's stories?",
    "Should this epic replace the existing tickets under AI-764?",
    "Cancel AI-12 now that this covers it?",
  ])("GivenAQuestionProposingToReplaceTickets_When%s_ThenItLeavesItForAndyEvenInItsGrace", (q) => {
    // AI-817: closing, replacing or duplicating existing tickets changes the plan: Andy's call.
    const b = waiting({ proposal: { ...proposal, questions: [decision(q, false)] } });
    expect(breakdownChoice(b, none, ctx)).toEqual({ act: false, why: "replaces_tickets" });
    expect(breakdownChoice(b, none, { ...ctx, now: PROPOSED })).toEqual({
      act: false,
      why: "replaces_tickets",
    });
  });

  it("GivenTheChangeInAnOptionAndTheTicketsInTheLine_WhenChosen_ThenItLeavesItForAndy", () => {
    const q = {
      ...decision("Keep the earlier rough tickets?", false),
      options: [
        { label: "Close them", consequence: "One set of tickets." },
        { label: "Keep both", consequence: "Two sets." },
      ],
      recommendation: { answer: "Close them", reason: "One set." },
    };
    const b = waiting({ proposal: { ...proposal, questions: [q] } });
    expect(breakdownChoice(b, none, ctx)).toEqual({ act: false, why: "replaces_tickets" });
  });

  it.each([
    "Show pace?",
    "Should the run form close after saving?",
    "Which page lists the tickets?",
  ])("GivenAQuestionThatReplacesNothing_When%s_ThenItIsApproved", (q) => {
    const b = waiting({ proposal: { ...proposal, questions: [decision(q, false)] } });
    expect(breakdownChoice(b, none, ctx)).toMatchObject({ act: true });
  });
});

describe("Autopilot's actions on plans", () => {
  it("GivenAutopilot_WhenItsActionsAreRead_ThenItMayDecideBreakdownsButNeverPlansBriefsOrMilestones", () => {
    expect(can(AUTOPILOT_ACTOR, "decide_breakdown", "ai")).toBe(true);
    for (const action of ["decide_plan", "submit_brief", "change_milestones"] as const) {
      expect(AUTOPILOT_ACTIONS.has(action)).toBe(false);
      expect(can(AUTOPILOT_ACTOR, action, "ai")).toBe(false);
    }
  });
});

describe("AutopilotDrafts", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryEpicBreakdownStore;
  let log: InMemoryAutopilotLog;
  let queue: InMemoryWatchdogQueue;
  let tickets: TicketService;
  let breakdowns: EpicBreakdownService;
  let drafts: AutopilotDrafts;
  let autopilot: Autopilot;
  let project: Project;
  let epic: Ticket;

  const children = async () =>
    (await tracker.listTickets(project.id)).filter((t) => t.parentId === epic.id);
  const openQuestions = () => tracker.listQuestions({ ticketId: epic.id, status: "open" });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = PROPOSED;
    const clock = () => now;
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryEpicBreakdownStore();
    log = new InMemoryAutopilotLog();
    queue = new InMemoryWatchdogQueue();
    project = await tracker.createProject({ name: "Trail log", key: "TRL", repos: ["a/b"] });
    tickets = new TicketService(tracker, null, null, clock);
    const milestones = new MilestoneService(tracker, new InMemoryMilestoneStore(), null, clock);
    epic = await tickets.create(
      project.id,
      { type: "epic", title: "Log runs", body: "Slices", outcome: "Andy logs a run." },
      OWNER,
    );
    const m = await milestones.create(
      project.id,
      { name: "M1: Log runs", outcome: "Andy logs a run.", status: "approved" },
      OWNER,
    );
    await milestones.setEpicMilestone(project.id, epic.id, m.id, OWNER);
    let ids = 0;
    breakdowns = new EpicBreakdownService(tracker, store, tickets, milestones, clock, (e) =>
      drafts.schedule(e.projectId, e.id),
    );
    drafts = new AutopilotDrafts(tracker, log, store, breakdowns, queue, clock, () => `a${++ids}`);
    autopilot = new Autopilot(tracker, log, null as never, null as never, null, clock);
    autopilot.onBreakdownUndo((p, a, actor) => drafts.putBack(p, a, actor));
  });

  const propose = (p: EpicBreakdownProposal = proposal) =>
    breakdowns.propose(project.id, epic.key, p, OWNER);

  it("GivenANewDraft_WhenProposed_ThenItsCheckIsQueuedAtTheGraceEnd", async () => {
    await propose();
    expect([...queue.queued.values()]).toEqual([
      {
        kind: "autopilot_draft",
        projectId: project.id,
        epicId: epic.id,
        at: new Date(PROPOSED.getTime() + AUTOPILOT_DRAFT_GRACE_MS).toISOString(),
      },
    ]);
  });

  it("GivenTheGracePeriodRuns_WhenChecked_ThenEarlyAndNothingChanges", async () => {
    await propose();
    expect(await drafts.check(project.id, epic.id)).toBe("early");
    expect(await drafts.pass(project.id)).toEqual([]);
    expect((await store.get(project.id, epic.id))?.status).toBe("proposed");
  });

  it("GivenOnlyOptionalQuestionsOpen_WhenTheCheckArrivesAfterTheGrace_ThenItApprovesLogsAndComments", async () => {
    await propose();
    now = AFTER;

    expect(await drafts.check(project.id, epic.id)).toBe("approved");

    const stored = await store.get(project.id, epic.id);
    expect(stored).toMatchObject({ status: "approved", decidedBy: AUTOPILOT_ACTOR });
    expect((await children()).map((t) => t.title)).toEqual(["List runs", "Log a run"]);
    expect(await openQuestions()).toEqual([]);
    const [action] = (await log.get(project.id))!.actions;
    expect(action).toMatchObject({
      kind: "approve_breakdown",
      subject: { type: "epic_breakdown", id: epic.id, title: "TRL-1: Log runs" },
    });
    const events = await tracker.listEvents(project.id, epic.id);
    expect(events.some((e) => e.kind === "comment" && e.actor === AUTOPILOT_ACTOR)).toBe(true);
    // Once per draft: a second delivery does nothing.
    expect(await drafts.check(project.id, epic.id)).toBe("not_waiting");
  });

  it("GivenADueDraftWithNoQueuedCheck_WhenAnAutopilotTaskPassRuns_ThenItEndsWithTheDraftPass", async () => {
    await propose();
    queue.queued.clear(); // e.g. Autopilot switched on after the draft was proposed
    now = AFTER;
    const tasks = new AutopilotTasks(tracker, log, {} as never, tickets, null, () => now);
    tasks.onPass((p, budget) => drafts.pass(p, budget));

    const taken = await tasks.pass(project.id, null);

    expect(taken.map((a) => a.kind)).toEqual(["approve_breakdown"]);
    expect((await store.get(project.id, epic.id))?.status).toBe("approved");
  });

  it("GivenNoBudgetLeftInThePass_WhenTheDraftPassRuns_ThenNothingIsDecided", async () => {
    await propose();
    now = AFTER;
    expect(await drafts.pass(project.id, 0)).toEqual([]);
    expect((await store.get(project.id, epic.id))?.status).toBe("proposed");
  });

  it("GivenARequiredQuestionOpen_WhenPassed_ThenTheDraftWaitsForAndy", async () => {
    await propose({ ...proposal, questions: [decision("Sync to Strava?", true)] });
    now = AFTER;
    expect(await drafts.pass(project.id)).toEqual([]);
    expect((await store.get(project.id, epic.id))?.status).toBe("proposed");
    expect(await children()).toEqual([]);
  });

  it("GivenAutopilotOffOrPaused_WhenPassed_ThenNothingIsDecided", async () => {
    await propose();
    now = AFTER;
    await tracker.updateProject(project.id, { autopilot: false });
    expect(await drafts.pass(project.id)).toEqual([]);
    expect(await drafts.check(project.id, epic.id)).toBe("left");
    await tracker.updateProject(project.id, { autopilot: true, paused: true });
    expect(await drafts.pass(project.id)).toEqual([]);
    expect((await store.get(project.id, epic.id))?.status).toBe("proposed");
  });

  it("GivenAnApproval_WhenAndyUndoesIt_ThenTicketsAreCancelledAndTheDraftWaitsWithItsQuestionsAgain", async () => {
    await propose();
    now = AFTER;
    const [action] = await drafts.pass(project.id);

    await autopilot.undo(project.id, action!.id, OWNER);

    const kids = await children();
    expect(kids.map((t) => [t.stage, t.archived])).toEqual([
      ["cancelled", true],
      ["cancelled", true],
    ]);
    expect(await store.get(project.id, epic.id)).toMatchObject({
      status: "proposed",
      decidedBy: null,
      ticketIds: [],
    });
    expect((await openQuestions()).map((q) => q.text)).toEqual(["Show pace?"]);
    expect((await tracker.getTicket(project.id, epic.id))?.needsAttention).toBe(true);
    // Undone: Autopilot leaves this epic's draft to Andy from then on.
    expect(await drafts.pass(project.id)).toEqual([]);
  });

  it("GivenACreatedTicketStartedBuilding_WhenUndone_ThenRefusedAndNothingChanges", async () => {
    await propose({ ...proposal, questions: [] });
    now = AFTER;
    const [action] = await drafts.pass(project.id);
    const [first] = await children();
    await tracker.updateTicket(
      project.id,
      first!.id,
      { stage: { to: "in_progress", forced: true, reason: null } },
      OWNER,
    );

    await expect(autopilot.undo(project.id, action!.id, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
    });

    expect((await store.get(project.id, epic.id))?.status).toBe("approved");
    expect((await log.get(project.id))!.actions[0]?.undoneAt).toBeNull();
  });

  it("GivenAnApprovalThatFails_WhenPassed_ThenTheSlotIsGivenBack", async () => {
    await propose();
    now = AFTER;
    vi.spyOn(breakdowns, "decide").mockRejectedValueOnce(new Error("boom"));
    expect(await drafts.pass(project.id)).toEqual([]);
    expect((await log.get(project.id))?.actions ?? []).toEqual([]);
  });
});
