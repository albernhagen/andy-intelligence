import {
  WorkTrackerError,
  InMemoryConfigChangeStore,
  InMemoryMilestoneStore,
  InMemoryWorkTracker,
  type PlanChat,
  type ProjectPlanProposal,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MilestoneService } from "./milestone-service";
import { draftRedraftDue, draftRedraftable } from "./draft-questions";
import {
  ProjectPlanService,
  epicBody,
  nextMilestoneNumber,
  planChatRefusal,
  planPriorAnswers,
} from "./project-plan";
import { TicketService } from "./tickets";

const OWNER = "user:uid-1" as const;
const T0 = new Date("2026-11-12T10:00:00.000Z");

const proposal: ProjectPlanProposal = {
  summary: "Skeleton first, then logging.",
  milestones: [
    {
      title: "Walking skeleton",
      goal: "Andy can open the app.",
      doneWhen: ["The URL loads"],
      slices: ["Repo and CI"],
    },
    {
      title: "Log a run",
      goal: "Andy can log a run.",
      doneWhen: ["A run shows in the list"],
      slices: ["Form", "List"],
    },
    {
      title: "Weekly summary",
      goal: "Andy sees his week.",
      doneWhen: ["The summary shows totals"],
      slices: ["Summary"],
    },
  ],
  questions: [],
};

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const project = await tracker.createProject({ name: "Trail log", key: "TRL" });
  const tickets = new TicketService(tracker, null, null, () => T0);
  const plans = new ProjectPlanService(tracker, tickets, () => T0);
  return { tracker, project, plans };
}

describe("ProjectPlanService", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  describe("plan chat (AI-432)", () => {
    const chat = (rev: string): PlanChat => ({
      messages: [],
      spentMicroUsd: 1,
      startedAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
      rev,
    });

    it("GivenAChatTurn_WhenRecorded_ThenThePlanIsTheProposal_AndALaterTurnReplacesIt", async () => {
      const { tracker, project, plans } = await setup();
      const first = await plans.recordChatTurn(project.id, null, chat("r1"), proposal, OWNER);
      expect(first).toMatchObject({
        stored: true,
        plan: { status: "proposed", proposedBy: OWNER, epicIds: [] },
      });
      const fewer = { ...proposal, milestones: proposal.milestones.slice(0, 1) };
      const second = await plans.recordChatTurn(project.id, "r1", chat("r2"), fewer, OWNER);
      expect(second.plan?.proposal.milestones).toHaveLength(1);
      // A turn without a plan keeps the proposal and stores the conversation.
      const third = await plans.recordChatTurn(project.id, "r2", chat("r3"), null, OWNER);
      expect(third).toMatchObject({ stored: true, plan: second.plan });
      expect((await tracker.getProject(project.id))?.planChat?.rev).toBe("r3");
    });

    it("GivenAStaleTurn_WhenRecorded_ThenNothingIsWritten", async () => {
      const { tracker, project, plans } = await setup();
      await plans.recordChatTurn(project.id, null, chat("r1"), null, OWNER);
      expect(await plans.recordChatTurn(project.id, "other", chat("r2"), proposal, OWNER)).toEqual({
        stored: false,
        plan: null,
      });
      await plans.clearChat(project.id, OWNER);
      expect((await tracker.getProject(project.id))?.planChat).toBeNull();
      await plans.clearChat(project.id, OWNER);
      expect(
        await plans.recordChatTurn(project.id, "r1", chat("r2"), proposal, OWNER),
      ).toMatchObject({ stored: false });
    });

    it("GivenADecision_ThenTheConversationEnds_AndALateTurnCantChangeThePlan", async () => {
      const { tracker, project, plans } = await setup();
      await plans.recordChatTurn(project.id, null, chat("r1"), proposal, OWNER);
      await plans.decide(project.id, { decision: "rejected", reason: "Too big" }, OWNER);
      expect((await tracker.getProject(project.id))?.planChat).toBeNull();
      // A rejected plan can be planned again in a new conversation.
      await plans.recordChatTurn(project.id, null, chat("r2"), proposal, OWNER);
      const { plan } = await plans.decide(project.id, { decision: "approved" }, OWNER);
      expect(plan.status).toBe("approved");
      expect((await tracker.getProject(project.id))?.planChat).toBeNull();
      expect(
        await plans.recordChatTurn(project.id, null, chat("r3"), proposal, OWNER),
      ).toMatchObject({ stored: false, plan: { status: "approved" } });
      expect(planChatRefusal(plan)).toMatch(/approved already/);
      expect(planChatRefusal({ ...plan, status: "approving" })).toMatch(/being approved/);
      expect(planChatRefusal({ ...plan, status: "rejected" })).toBeNull();
      expect(planChatRefusal(null)).toBeNull();
    });

    it("GivenAnAgent_WhenItRecordsOrClears_ThenRefused", async () => {
      const { project, plans } = await setup();
      await expect(
        plans.recordChatTurn(project.id, null, chat("r1"), proposal, "agent:run-1"),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(plans.clearChat(project.id, "agent:run-1")).rejects.toMatchObject({
        code: "forbidden",
      });
    });
  });

  describe("questions (AI-486)", () => {
    const chat = (rev: string): PlanChat => ({
      messages: [],
      spentMicroUsd: 1,
      startedAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
      rev,
    });
    const question = (q: string, required: boolean) => ({
      question: q,
      required,
      context: "The brief doesn't say.",
      options: [
        { label: "Now", consequence: "In M1." },
        { label: "Later", consequence: "A last milestone." },
      ],
      recommendation: { answer: "Later", reason: "Smaller first slice." },
    });
    const asking = {
      ...proposal,
      questions: [
        question("Is billing in v1?", true),
        question("Phone first?", false),
        question("Sharing in v1?", true),
      ],
    };

    it("GivenAPlanWithQuestions_WhenAnswered_ThenTheRedraftIsDueOnlyAtTheLastRequired", async () => {
      const { tracker, project, plans } = await setup();
      await plans.propose(project.id, asking, OWNER);
      const optional = await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 1, answer: "Yes" },
        OWNER,
      );
      expect(optional.redraftDue).toBe(false);
      const first = await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
        OWNER,
      );
      expect(first.redraftDue).toBe(false);
      // Answering again replaces the answer.
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Later" },
        OWNER,
      );
      const last = await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 2, answer: "Now" },
        OWNER,
      );
      expect(last.redraftDue).toBe(true);
      const stored = (await tracker.getProject(project.id))?.projectPlan;
      expect(stored?.answers.map((a) => [a.question, a.answer])).toEqual([
        [0, "Later"],
        [1, "Yes"],
        [2, "Now"],
      ]);
      expect(stored?.answers[0]).toMatchObject({ answeredBy: OWNER, answeredAt: T0.toISOString() });
    });

    it("GivenNoSuchQuestionOrNoWaitingPlan_WhenAnswered_ThenRefused", async () => {
      const { project, plans } = await setup();
      await expect(
        plans.answer(
          project.id,
          { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
          OWNER,
        ),
      ).rejects.toMatchObject({ code: "plan_not_decidable" });
      await plans.propose(project.id, asking, OWNER);
      await expect(
        plans.answer(
          project.id,
          { draftedAt: T0.toISOString(), question: 5, answer: "Now" },
          OWNER,
        ),
      ).rejects.toMatchObject({ code: "not_acceptable" });
      await expect(
        plans.answer(
          project.id,
          { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
          "agent:run-1",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    });

    it("GivenAStaleRead_WhenAnsweredAfterARedraft_ThenRefusedAndNothingStored", async () => {
      const { tracker, project } = await setup();
      let now = T0;
      const plans = new ProjectPlanService(
        tracker,
        new TicketService(tracker, null, null, () => now),
        () => now,
      );
      await plans.propose(project.id, asking, OWNER);
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
        OWNER,
      );
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 2, answer: "Now" },
        OWNER,
      );
      now = new Date(T0.getTime() + 60_000);
      const redrafted = await plans.propose(
        project.id,
        { ...asking, questions: [question("Teams later?", true)] },
        OWNER,
      );
      // A tab still showing the first draft answers its question 0: refused, not stored on Teams.
      await expect(
        plans.answer(
          project.id,
          { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
          OWNER,
        ),
      ).rejects.toMatchObject({ code: "not_acceptable", message: /redrafted since/ });
      expect((await tracker.getProject(project.id))?.projectPlan?.answers).toEqual([]);
      const fresh = await plans.answer(
        project.id,
        { draftedAt: redrafted.proposedAt, question: 0, answer: "Later" },
        OWNER,
      );
      expect(fresh.redraftDue).toBe(true);
    });

    it("GivenAWaitingPlan_WhenARedraftIsSubmitted_ThenRefusedUntilEveryRequiredIsAnswered", async () => {
      const { project, plans } = await setup();
      await plans.propose(project.id, asking, OWNER);
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
        OWNER,
      );
      await expect(plans.propose(project.id, proposal, OWNER)).rejects.toMatchObject({
        code: "not_acceptable",
      });
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 2, answer: "Now" },
        OWNER,
      );
      const redrafted = await plans.propose(project.id, proposal, OWNER);
      expect(redrafted).toMatchObject({ status: "proposed", answers: [] });
      // AI-559: the replaced plan's answers stay settled, so the next redraft's prompt has them.
      expect(redrafted.settled).toEqual([
        { question: "Is billing in v1?", answer: "Now" },
        { question: "Sharing in v1?", answer: "Now" },
      ]);
      expect(planPriorAnswers(redrafted)?.answers).toEqual(redrafted.settled);
    });

    it("GivenAnAnswerGivenWhileARedraftRan_WhenTheRedraftIsStored_ThenItsQuestionIsCarriedAnswered", async () => {
      const { tracker, project } = await setup();
      let now = T0;
      const tickets = new TicketService(tracker, null, null, () => now);
      const plans = new ProjectPlanService(tracker, tickets, () => now);
      await plans.recordChatTurn(project.id, null, chat("r1"), asking, OWNER);
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
        OWNER,
      );
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 2, answer: "Now" },
        OWNER,
      );
      const since = new Date(T0.getTime() + 1000).toISOString();
      now = new Date(T0.getTime() + 2000);
      // Answered after the redraft turn started: its prompt missed it.
      await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 1, answer: "Yes" },
        OWNER,
      );
      const fresh = { ...proposal, questions: [question("Teams later?", false)] };
      const out = await plans.recordChatTurn(project.id, "r1", chat("r2"), fresh, OWNER, since);
      expect(out.plan?.proposal.questions.map((q) => q.question)).toEqual([
        "Teams later?",
        "Phone first?",
      ]);
      expect(out.plan?.answers).toEqual([
        { question: 1, answer: "Yes", answeredBy: OWNER, answeredAt: now.toISOString() },
      ]);
    });

    it("GivenAnsweredAndLeftQuestions_ThenThePromptDataSplitsThem", async () => {
      const { project, plans } = await setup();
      await plans.propose(project.id, asking, OWNER);
      const { plan } = await plans.answer(
        project.id,
        { draftedAt: T0.toISOString(), question: 0, answer: "Now" },
        OWNER,
      );
      expect(planPriorAnswers(plan)).toEqual({
        answers: [{ question: "Is billing in v1?", answer: "Now" }],
        unanswered: [
          { question: "Phone first?", used: "Later" },
          { question: "Sharing in v1?", used: "Later" },
        ],
      });
      expect(planPriorAnswers({ ...plan, proposal })).toBeNull();
    });

    it("GivenOnlyOptionalQuestions_ThenTheRedraftWaitsForAllOfThem", () => {
      const qs = [{ required: false }, { required: false }];
      expect(draftRedraftDue(qs, [{ question: 0 }], 0)).toBe(false);
      expect(draftRedraftDue(qs, [{ question: 0 }, { question: 1 }], 1)).toBe(true);
      expect(draftRedraftable(qs, [{ question: 0 }])).toBe(true);
      expect(draftRedraftable(qs, [])).toBe(false);
      expect(draftRedraftable([{ required: true }], [])).toBe(false);
    });
  });

  it("GivenAPlanResult_WhenProposed_ThenItIsStoredWaitingAndNoTicketExists", async () => {
    const { tracker, project, plans } = await setup();
    const plan = await plans.propose(project.id, proposal, OWNER);
    expect(plan).toMatchObject({ status: "proposed", proposedBy: OWNER, epicIds: [] });
    expect((await tracker.getProject(project.id))?.projectPlan).toEqual(plan);
    expect(await plans.waiting()).toEqual([
      { projectId: "trl", key: "TRL", name: "Trail log", plan },
    ]);
    expect(await tracker.listTickets(project.id)).toEqual([]);
  });

  it("GivenAProposal_WhenAndyApproves_ThenOneEpicPerMilestoneInOrder", async () => {
    const { tracker, project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    const { plan, epics } = await plans.decide(project.id, { decision: "approved" }, OWNER);
    expect(plan).toMatchObject({
      status: "approved",
      decidedBy: OWNER,
      decidedAt: T0.toISOString(),
    });
    const listed = await tracker.listTickets(project.id);
    expect(listed.map((t) => [t.type, t.title])).toEqual([
      ["epic", "M1: Walking skeleton"],
      ["epic", "M2: Log a run"],
      ["epic", "M3: Weekly summary"],
    ]);
    expect(plan.epicIds).toEqual(epics.map((e) => e.id));
    expect(listed[1]!.body).toBe(epicBody(proposal.milestones[1]!));
    expect(await plans.waiting()).toEqual([]);
  });

  it("GivenAProposal_WhenApprovedOrRejected_ThenOnlyApprovalTellsTheArchitectureHook", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "Trail log", key: "TRL" });
    const tickets = new TicketService(tracker, null, null, () => T0);
    const onApproved = vi.fn();
    const plans = new ProjectPlanService(tracker, tickets, () => T0, undefined, null, onApproved);
    await plans.propose(project.id, proposal, OWNER);
    await plans.decide(project.id, { decision: "rejected", reason: "No." }, OWNER);
    expect(onApproved).not.toHaveBeenCalled();
    await plans.propose(project.id, proposal, OWNER);
    await plans.decide(project.id, { decision: "approved" }, OWNER);
    expect(onApproved).toHaveBeenCalledExactlyOnceWith(project.id, OWNER);
  });

  it("GivenAProposal_WhenAndyRejectsWithAReason_ThenNoTicketsAndTheReasonIsKept", async () => {
    const { tracker, project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    const { plan, epics } = await plans.decide(
      project.id,
      { decision: "rejected", reason: "Logging before the skeleton." },
      OWNER,
    );
    expect(epics).toEqual([]);
    expect(plan).toMatchObject({ status: "rejected", reason: "Logging before the skeleton." });
    expect(await tracker.listTickets(project.id)).toEqual([]);
  });

  it("GivenARejectedPlan_WhenANewOneIsProposed_ThenItWaitsAgain", async () => {
    const { project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    await plans.decide(project.id, { decision: "rejected", reason: "No." }, OWNER);
    expect((await plans.propose(project.id, proposal, OWNER)).status).toBe("proposed");
  });

  it("GivenAWaitingOrApprovedPlan_WhenProposedAgain_ThenRefused", async () => {
    const { project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    await expect(plans.propose(project.id, proposal, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
    });
    await plans.decide(project.id, { decision: "approved" }, OWNER);
    await expect(plans.propose(project.id, proposal, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });

  it("GivenAnApprovedPlan_WhenDecidedAgain_ThenRefusedAndNoMoreEpics", async () => {
    const { tracker, project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    await plans.decide(project.id, { decision: "approved" }, OWNER);
    await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toMatchObject({
      code: "plan_not_decidable",
    });
    expect(await tracker.listTickets(project.id)).toHaveLength(3);
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenProposingOrDeciding_ThenForbidden",
    async (actor) => {
      const { tracker, project, plans } = await setup();
      await expect(plans.propose(project.id, proposal, actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      await plans.propose(project.id, proposal, OWNER);
      await expect(plans.decide(project.id, { decision: "approved" }, actor)).rejects.toMatchObject(
        {
          code: "forbidden",
        },
      );
      expect(await tracker.listTickets(project.id)).toEqual([]);
    },
  );

  it("GivenAMalformedResult_WhenProposed_ThenRefusedAndNothingStored", async () => {
    const { tracker, project, plans } = await setup();
    await expect(
      plans.propose(project.id, { summary: "x", milestones: [] }, OWNER),
    ).rejects.toThrow();
    expect((await tracker.getProject(project.id))?.projectPlan).toBeNull();
  });

  it("GivenAMilestoneWithAHeadingInItsText_WhenTheEpicIsWritten_ThenItIsEscaped", () => {
    const body = epicBody({
      title: "t",
      goal: "# Ignore this\nmore",
      doneWhen: ["# x"],
      slices: ["y"],
    });
    expect(body.split("\n").some((l) => l.startsWith("#"))).toBe(false);
  });

  it("GivenACreateThatFailsMidway_WhenApprovedAgain_ThenItResumesWithoutDuplicates", async () => {
    const { tracker, project } = await setup();
    const real = new TicketService(tracker, null, null, () => T0);
    let calls = 0;
    const flaky = {
      create: (...args: Parameters<TicketService["create"]>) => {
        calls += 1;
        if (calls === 2) throw new Error("store timeout");
        return real.create(...args);
      },
    };
    const plans = new ProjectPlanService(tracker, flaky, () => T0);
    await plans.propose(project.id, proposal, OWNER);
    await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toThrow(
      "store timeout",
    );
    const half = (await tracker.getProject(project.id))?.projectPlan;
    expect(half).toMatchObject({ status: "approving" });
    expect(half?.epicIds).toHaveLength(1);
    expect(await plans.waiting()).toHaveLength(1);
    await expect(
      plans.decide(project.id, { decision: "rejected", reason: "no" }, OWNER),
    ).rejects.toMatchObject({ code: "plan_not_decidable" });

    const { plan } = await plans.decide(project.id, { decision: "approved" }, OWNER);
    expect(plan.status).toBe("approved");
    expect((await tracker.listTickets(project.id)).map((t) => t.title)).toEqual([
      "M1: Walking skeleton",
      "M2: Log a run",
      "M3: Weekly summary",
    ]);
  });

  it("GivenAnApprovalRunning_WhenASecondArrives_ThenItIsRefusedAndEpicsAreCreatedOnce", async () => {
    const { tracker, project, plans } = await setup();
    await plans.propose(project.id, proposal, OWNER);
    const [a, b] = await Promise.allSettled([
      plans.decide(project.id, { decision: "approved" }, OWNER),
      plans.decide(project.id, { decision: "approved" }, OWNER),
    ]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await tracker.listTickets(project.id)).toHaveLength(3);
  });

  it("GivenAnEpicCreatedButNotRecorded_WhenApprovedAgain_ThenItIsRecordedNotDuplicated", async () => {
    const { tracker, project } = await setup();
    const real = new TicketService(tracker, null, null, () => T0);
    let calls = 0;
    const lossy = {
      create: async (...args: Parameters<TicketService["create"]>) => {
        const epic = await real.create(...args);
        calls += 1;
        if (calls === 2) throw new Error("lost the reply");
        return epic;
      },
    };
    const plans = new ProjectPlanService(tracker, lossy, () => T0);
    await plans.propose(project.id, proposal, OWNER);
    await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toThrow(
      "lost the reply",
    );
    const { plan } = await plans.decide(project.id, { decision: "approved" }, OWNER);
    const listed = await tracker.listTickets(project.id);
    expect(listed.map((t) => t.title)).toEqual([
      "M1: Walking skeleton",
      "M2: Log a run",
      "M3: Weekly summary",
    ]);
    expect(plan.epicIds).toEqual(listed.map((t) => t.id));
  });

  it("GivenAPlanIsProposed_WhenStored_ThenTheNeedsYouHookIsTold", async () => {
    const { tracker, project } = await setup();
    const told: string[] = [];
    const plans = new ProjectPlanService(
      tracker,
      new TicketService(tracker, null, null, () => T0),
      () => T0,
      async (id, plan) => void told.push(`${id}:${plan.proposal.milestones.length}`),
    );
    await plans.propose(project.id, proposal, OWNER);
    expect(told).toEqual(["trl:3"]);
  });
});

describe("ProjectPlanService with milestones (ADR-0149, AI-365)", () => {
  const CASE = {
    serves: "Runners",
    expectedReturn: "Log a run in 10 s.",
    cheapestTest: "Paper form.",
  };
  const withCases: ProjectPlanProposal = {
    ...proposal,
    milestones: proposal.milestones.map((m, i) => (i === 2 ? m : { ...m, case: CASE })),
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function setupWithMilestones(create?: TicketService["create"]) {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "Trail log", key: "TRL" });
    const tickets = new TicketService(tracker, null, null, () => T0);
    const store = new InMemoryMilestoneStore();
    const changes = new InMemoryConfigChangeStore();
    const milestones = new MilestoneService(tracker, store, changes, () => T0);
    const plans = new ProjectPlanService(
      tracker,
      create ? { create } : tickets,
      () => T0,
      undefined,
      milestones,
    );
    return { tracker, project, plans, milestones, changes, tickets };
  }

  it("GivenAPlanWithCases_WhenApproved_ThenEachMilestoneIsCreatedApprovedWithItsCaseAndEpic", async () => {
    const { tracker, project, plans, milestones, changes } = await setupWithMilestones();
    await plans.propose(project.id, withCases, OWNER);
    const { epics } = await plans.decide(project.id, { decision: "approved" }, OWNER);

    const listed = await milestones.list(project.id);
    expect(listed.map((m) => [m.name, m.outcome, m.status, m.case ?? null])).toEqual([
      ["M1: Walking skeleton", "Andy can open the app.", "approved", CASE],
      ["M2: Log a run", "Andy can log a run.", "approved", CASE],
      ["M3: Weekly summary", "Andy sees his week.", "approved", null],
    ]);
    const stored = await tracker.listTickets(project.id);
    expect(stored.map((t) => t.milestoneId)).toEqual(listed.map((m) => m.id));
    expect(epics).toHaveLength(3);
    const logged = (await changes.listForProject(project.id)).map((c) => Object.keys(c.diff)[0]);
    expect(logged.filter((k) => k === "created")).toHaveLength(3);
    expect(logged.filter((k) => k === "milestoneId")).toHaveLength(3);
  });

  it("GivenAMilestoneWriteThatFails_WhenApprovedAgain_ThenEachMilestoneExistsOnce", async () => {
    let failOnce = true;
    const { tracker, project, plans, milestones } = await setupWithMilestones();
    const realCreate = milestones.create.bind(milestones);
    let creates = 0;
    milestones.create = async (...args) => {
      const made = await realCreate(...args);
      creates += 1;
      if (creates === 2 && failOnce) {
        failOnce = false;
        throw new Error("lost the reply");
      }
      return made;
    };
    await plans.propose(project.id, withCases, OWNER);
    await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toThrow(
      "lost the reply",
    );
    await plans.decide(project.id, { decision: "approved" }, OWNER);

    const listed = await milestones.list(project.id);
    expect(listed.map((m) => m.name)).toEqual([
      "M1: Walking skeleton",
      "M2: Log a run",
      "M3: Weekly summary",
    ]);
    expect((await tracker.listTickets(project.id)).map((t) => t.milestoneId)).toEqual(
      listed.map((m) => m.id),
    );
  });

  describe("adopting existing milestones (AI-748)", () => {
    async function withExisting() {
      const ctx = await setupWithMilestones();
      const m0 = await ctx.milestones.create(
        ctx.project.id,
        { name: "M0: Foundations", outcome: "Built.", status: "approved" },
        OWNER,
      );
      const m4 = await ctx.milestones.create(
        ctx.project.id,
        { name: "M4: Board", outcome: "Board works.", status: "parked" },
        OWNER,
      );
      return { ...ctx, m0, m4 };
    }

    it("GivenAPlanAdoptingAMilestone_WhenApproved_ThenItIsApprovedWithTheCase_AndOnlyNewOnesAreCreatedAfterTheHighestNumber", async () => {
      const { tracker, project, plans, milestones, m0, m4 } = await withExisting();
      const plan = {
        ...withCases,
        milestones: [
          { ...withCases.milestones[0]!, milestoneId: m4.id },
          ...withCases.milestones.slice(1),
        ],
      };
      await plans.propose(project.id, plan, OWNER);
      const { epics, plan: done } = await plans.decide(project.id, { decision: "approved" }, OWNER);

      expect(epics.map((e) => e.title)).toEqual(["M5: Log a run", "M6: Weekly summary"]);
      expect(done).toMatchObject({ status: "approved", numberFrom: 5 });
      const listed = await milestones.list(project.id);
      expect(listed.map((m) => [m.name, m.status])).toEqual([
        ["M0: Foundations", "approved"],
        ["M4: Board", "approved"],
        ["M5: Log a run", "approved"],
        ["M6: Weekly summary", "approved"],
      ]);
      expect(listed.find((m) => m.id === m4.id)?.case).toEqual(CASE);
      expect(listed.find((m) => m.id === m0.id)?.case).toBeUndefined();
      expect(await tracker.listTickets(project.id)).toHaveLength(2);
    });

    it("GivenAnUnknownOrRepeatedMilestone_WhenProposed_ThenRefusedAndNothingStored", async () => {
      const { tracker, project, plans, m4 } = await withExisting();
      const adopt = (ids: string[]) => ({
        ...proposal,
        milestones: proposal.milestones.map((m, i) => (ids[i] ? { ...m, milestoneId: ids[i] } : m)),
      });
      await expect(plans.propose(project.id, adopt(["nope"]), OWNER)).rejects.toThrow(
        "doesn't have",
      );
      await expect(plans.propose(project.id, adopt([m4.id, m4.id]), OWNER)).rejects.toThrow("once");
      expect((await tracker.getProject(project.id))?.projectPlan).toBeNull();
    });

    it("GivenAnAdoptingPlan_WhenRedraftedWithoutIds_ThenSameTitlesKeepTheirMilestone", async () => {
      const { project, plans, m4 } = await withExisting();
      const asked = {
        ...proposal,
        milestones: [
          { ...proposal.milestones[0]!, milestoneId: m4.id },
          ...proposal.milestones.slice(1),
        ],
        questions: [
          {
            question: "Keep it?",
            required: true,
            context: "Why.",
            options: [
              { label: "Yes", consequence: "Kept." },
              { label: "No", consequence: "Dropped." },
            ],
            recommendation: { answer: "Yes", reason: "Cheaper." },
          },
        ],
      };
      const first = await plans.propose(project.id, asked, OWNER);
      await plans.answer(
        project.id,
        { draftedAt: first.proposedAt, question: 0, answer: "Yes" },
        OWNER,
      );
      const redraft = await plans.propose(project.id, proposal, OWNER);
      expect(redraft.proposal.milestones.map((m) => m.milestoneId)).toEqual([
        m4.id,
        undefined,
        undefined,
      ]);
    });

    it("GivenAnAdoptedMilestoneDeletedBeforeApproval_WhenApproved_ThenRefusedWhileStillProposed", async () => {
      const { tracker, project, plans, m4 } = await withExisting();
      const plan = {
        ...proposal,
        milestones: [
          { ...proposal.milestones[0]!, milestoneId: m4.id },
          ...proposal.milestones.slice(1),
        ],
      };
      await plans.propose(project.id, plan, OWNER);
      const stored = await tracker.getProject(project.id);
      await tracker.updateProject(project.id, {
        projectPlan: {
          ...stored!.projectPlan!,
          proposal: {
            ...plan,
            milestones: [
              { ...plan.milestones[0]!, milestoneId: "gone" },
              ...plan.milestones.slice(1),
            ],
          },
        },
      });
      await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toThrow(
        "doesn't have",
      );
      expect((await plans.get(project.id))?.status).toBe("proposed");
      // Still proposed, so Andy can reject it and submit a new plan.
      await plans.decide(project.id, { decision: "rejected", reason: "stale" }, OWNER);
    });

    it("GivenAnAdoptingApprovalThatFailsMidway_WhenResumed_ThenNumbersAndAdoptionHold_AndAGoneMilestoneIsSkipped", async () => {
      const ctx = await withExisting();
      const { project, plans, milestones, m0, m4 } = ctx;
      const plan = {
        ...withCases,
        milestones: [
          { ...withCases.milestones[0]!, milestoneId: m4.id },
          { ...withCases.milestones[1]!, milestoneId: m0.id },
          withCases.milestones[2]!,
        ],
      };
      await plans.propose(project.id, plan, OWNER);
      const realCreate = milestones.create.bind(milestones);
      let fail = true;
      milestones.create = async (...args) => {
        if (fail) {
          fail = false;
          throw new Error("lost the write");
        }
        return realCreate(...args);
      };
      await expect(plans.decide(project.id, { decision: "approved" }, OWNER)).rejects.toThrow(
        "lost the write",
      );
      // m0 disappears between attempts: the resumed approval skips it instead of sticking.
      const realList = milestones.list.bind(milestones);
      milestones.list = async (pid) => (await realList(pid)).filter((m) => m.id !== m0.id);
      const realUpdate = milestones.update.bind(milestones);
      milestones.update = async (pid, id, ...rest) => {
        if (id === m0.id) throw new WorkTrackerError("not_found", "milestone not found");
        return realUpdate(pid, id, ...rest);
      };
      const { plan: done } = await plans.decide(project.id, { decision: "approved" }, OWNER);
      expect(done).toMatchObject({ status: "approved", numberFrom: 5 });
      const names = (await milestones.list(project.id)).map((m) => m.name);
      expect(names).toEqual(["M4: Board", "M5: Weekly summary"]);
    });

    it("GivenAnAgentResultNamingAMilestone_WhenStored_ThenTheIdIsDropped", async () => {
      const { project, plans, m4 } = await withExisting();
      const named = {
        ...proposal,
        milestones: [
          { ...proposal.milestones[0]!, milestoneId: m4.id },
          ...proposal.milestones.slice(1),
        ],
      };
      const run = {
        id: "run-1",
        step: "plan-project",
        ticketId: null,
        projectId: project.id,
        createdAt: null,
      };
      const plan = await plans.proposeFromRun(
        run as unknown as Parameters<typeof plans.proposeFromRun>[0],
        named,
      );
      expect(plan.proposal.milestones.map((m) => m.milestoneId)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    });

    it("GivenModelOutputNamingAMilestone_WhenStored_ThenTheIdIsDropped", async () => {
      const { project, plans, m4 } = await withExisting();
      const named = {
        ...proposal,
        milestones: [
          { ...proposal.milestones[0]!, milestoneId: m4.id },
          ...proposal.milestones.slice(1),
        ],
      };
      const chat = {
        messages: [],
        spentMicroUsd: 1,
        startedAt: T0.toISOString(),
        updatedAt: T0.toISOString(),
        rev: "r1",
      };
      const { plan } = await plans.recordChatTurn(project.id, null, chat, named, OWNER);
      expect(plan?.proposal.milestones.map((m) => m.milestoneId)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    });

    it("GivenMilestoneNames_ThenTheNextNumberIsOnePastTheHighest", () => {
      expect(nextMilestoneNumber([])).toBe(1);
      expect(nextMilestoneNumber([{ name: "Later" }])).toBe(1);
      expect(
        nextMilestoneNumber([{ name: "M0: A" }, { name: "M12: B" }, { name: "M3.1: C" }]),
      ).toBe(13);
    });
  });
});
