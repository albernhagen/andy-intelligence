import { describe, expect, it } from "vitest";
import type { EpicBreakdown, Ticket } from "@andy/contracts";
import {
  breakdownQuestionCounts,
  epicWorkflow,
  questionWords,
  runningOf,
  workflowSettings,
  type EpicWorkflowInput,
  type WorkflowSettings,
} from "./workflow";
import {
  interviewDraftFact,
  milestoneWorkflow,
  type MilestoneEpicFact,
  type MilestoneWorkflowInput,
} from "./workflow-milestone";
import {
  latestPullRequestLink,
  subjectWorkflow,
  ticketWorkflow,
  type TicketWorkflowInput,
} from "./workflow-ticket";

const NOW = new Date("2026-12-05T06:00:00.000Z");
const SINCE = "2026-12-05T05:58:00.000Z";
const SETTINGS: WorkflowSettings = {
  autoRefine: true,
  autoBuild: true,
  mergeMode: "all-clean",
  autoPlan: null,
};
const COUNTS = { needsYou: 0, inReview: 0, inProgress: 0, notStarted: 0, blocked: 0 };

const proposal = (tickets: number, questions: { required: boolean }[] = []) =>
  ({
    summary: "s",
    tickets: Array.from({ length: tickets }, () => ({})),
    questions,
  }) as unknown as EpicBreakdown["proposal"];

function milestone(over: Partial<MilestoneWorkflowInput> = {}): MilestoneWorkflowInput {
  return {
    projectId: "medi",
    milestone: { id: "m1", name: "M1", status: "approved", done: false },
    epics: [],
    counts: COUNTS,
    progress: { done: 0, total: 0 },
    interview: null,
    chat: { on: true },
    settings: SETTINGS,
    ...over,
  };
}

const epicFact = (key: string, over: Partial<MilestoneEpicFact> = {}): MilestoneEpicFact => ({
  id: `id-${key}`,
  key,
  tickets: 0,
  breakdown: null,
  questions: null,
  drafting: null,
  ...over,
});

describe("milestoneWorkflow", () => {
  it("GivenNotReviewed_WhenDerived_ThenAndyApprovesOnTheMilestonePage", () => {
    const w = milestoneWorkflow(
      milestone({ milestone: { id: "m1", name: "M1", status: "not_reviewed", done: false } }),
      NOW,
    );
    expect(w).toMatchObject({ current: "approve", actor: "andy" });
    expect(w.action?.href).toBe("/p/medi/m/m1");
    expect(w.steps[0]).toMatchObject({ key: "approve", state: "current" });
  });

  it("GivenNoEpicsAndChatOn_WhenDerived_ThenTheInterviewIsTheMove", () => {
    const w = milestoneWorkflow(milestone(), NOW);
    expect(w).toMatchObject({ current: "plan", actor: "andy" });
    expect(w.action).toEqual({
      label: "Interview with Claude",
      href: "/p/medi/m/m1#milestone-interview",
    });
    expect(w.steps.map((s) => s.state)).toEqual(["done", "current", "todo", "todo", "todo"]);
  });

  it("GivenAnInterviewTurnRunning_WhenDerived_ThenNothingForAndyAndItShowsSince", () => {
    const w = milestoneWorkflow(
      milestone({
        interview: {
          kind: "mine",
          draft: null,
          turn: { runId: "r1", since: SINCE },
          accepting: false,
        },
      }),
      NOW,
    );
    expect(w.actor).toBe("system");
    expect(w.action).toBeNull();
    expect(w.running).toMatchObject({
      label: "Claude is drafting epics and their tickets",
      since: SINCE,
    });
    expect(w.next).toMatch(/^Nothing for you yet/);
  });

  it("GivenADraftWithRequiredQuestions_WhenDerived_ThenAndyAnswersThemWithCounts", () => {
    const w = milestoneWorkflow(
      milestone({
        interview: {
          kind: "mine",
          draft: { epics: 2, stories: 7, questions: { required: 2, optional: 1 } },
          turn: null,
          accepting: false,
        },
      }),
      NOW,
    );
    expect(w).toMatchObject({ actor: "andy", questions: { required: 2, optional: 1 } });
    expect(w.action?.label).toBe("Answer 2 required questions");
    expect(w.headline).toContain("2 required and 1 optional questions");
  });

  it("GivenADraftWithOnlyOptionalQuestionsLeft_WhenDerived_ThenAndyAccepts", () => {
    const w = milestoneWorkflow(
      milestone({
        interview: {
          kind: "mine",
          draft: { epics: 2, stories: 7, questions: { required: 0, optional: 1 } },
          turn: null,
          accepting: false,
        },
      }),
      NOW,
    );
    expect(w.action?.label).toBe("Accept the proposal");
    expect(w.headline).toContain("1 optional question left");
  });

  it("GivenEpicsAndOneDrafting_WhenAnotherWaitsOnAnswers_ThenAndyAnswersAndTheRunShows", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [
          epicFact("MEDI-3", { drafting: { runId: "r2", since: SINCE } }),
          epicFact("MEDI-4", {
            breakdown: { status: "proposed", proposal: proposal(5) },
            questions: { required: 1, optional: 2 },
          }),
        ],
      }),
      NOW,
    );
    expect(w).toMatchObject({ current: "breakdown", actor: "andy" });
    expect(w.action).toEqual({
      label: "Answer 1 required question on MEDI-4",
      href: "/p/medi/t/MEDI-4#breakdown",
    });
    expect(w.running).toMatchObject({
      label: "Claude is drafting tickets for MEDI-3",
      href: "/p/medi/runs/r2",
    });
    expect(w.questions).toEqual({ required: 1, optional: 2 });
  });

  it("GivenOnlyDraftsRunning_WhenDerived_ThenNothingForAndyUntilTheyFinish", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [
          epicFact("MEDI-3", { drafting: { runId: "r2", since: SINCE } }),
          epicFact("MEDI-4", { drafting: { runId: "r3", since: "2026-12-05T05:59:00.000Z" } }),
        ],
      }),
      NOW,
    );
    expect(w.actor).toBe("system");
    expect(w.running).toMatchObject({
      label: "Claude is drafting tickets for 2 epics",
      since: SINCE,
    });
    expect(w.running?.href).toBeNull();
  });

  it("GivenADraftReady_WhenNoQuestionsAreRequired_ThenAndyApprovesIt", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [
          epicFact("MEDI-4", {
            breakdown: { status: "proposed", proposal: proposal(5) },
            questions: { required: 0, optional: 0 },
          }),
        ],
      }),
      NOW,
    );
    expect(w.action?.label).toBe("Approve MEDI-4's 5 tickets");
    expect(w.questions).toBeNull();
  });

  it("GivenAnApprovalCreatingTickets_WhenNothingElseWaits_ThenItRunsAndNothingForAndy", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [
          epicFact("MEDI-4", { breakdown: { status: "approving", proposal: proposal(5) } }),
          epicFact("MEDI-5", { tickets: 3 }),
        ],
        progress: { done: 0, total: 3 },
      }),
      NOW,
    );
    expect(w).toMatchObject({ current: "breakdown", actor: "system" });
    expect(w.running).toMatchObject({
      label: "Creating tickets from MEDI-4's approved draft",
      href: "/p/medi/t/MEDI-4#breakdown",
    });
    expect(w.next).toBe("Nothing for you yet. Then its tickets show on the epic.");
  });

  it("GivenAnEpicToDraftWhileAnotherDrafts_WhenDerived_ThenAndysMoveLeadsAndTheRunShows", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [
          epicFact("MEDI-3", { drafting: { runId: "r2", since: SINCE } }),
          epicFact("MEDI-5"),
        ],
      }),
      NOW,
    );
    expect(w).toMatchObject({ actor: "andy", action: { label: "Draft tickets for MEDI-5" } });
    expect(w.running?.label).toBe("Claude is drafting tickets for MEDI-3");
  });

  it("GivenADoneEpicWithNoTicketsBesideAnOpenOne_WhenDerived_ThenNoDraftMoveForIt", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [epicFact("MEDI-3", { closed: true }), epicFact("MEDI-5", { tickets: 2 })],
        counts: { ...COUNTS, inProgress: 2 },
        progress: { done: 0, total: 2 },
      }),
      NOW,
    );
    expect(w.current).toBe("build");
    expect(w.action?.label ?? "").not.toMatch(/Draft tickets/);
  });

  it("GivenAnEpicWithNoTickets_WhenNothingDrafts_ThenAndyStartsTheDraft", () => {
    const w = milestoneWorkflow(milestone({ epics: [epicFact("MEDI-5")] }), NOW);
    expect(w.action?.label).toBe("Draft tickets for MEDI-5");
  });

  it("GivenEveryEpicHasTicketsAndAutoBuildOn_WhenSomeRun_ThenTheSystemBuilds", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [epicFact("MEDI-5", { tickets: 4 })],
        counts: { ...COUNTS, inProgress: 1, notStarted: 3 },
        progress: { done: 0, total: 4 },
      }),
      NOW,
    );
    expect(w).toMatchObject({ current: "build", actor: "system" });
    expect(w.next).toContain("auto-build");
  });

  it("GivenTicketsNeedAndy_WhenBuilding_ThenAndyLeads", () => {
    const w = milestoneWorkflow(
      milestone({
        epics: [epicFact("MEDI-5", { tickets: 4 })],
        counts: { ...COUNTS, needsYou: 2 },
        progress: { done: 1, total: 4 },
      }),
      NOW,
    );
    expect(w).toMatchObject({ actor: "andy" });
    expect(w.headline).toBe("2 tickets wait on you; 1 of 4 done.");
  });

  it("GivenDone_WhenDerived_ThenEveryStepIsDone", () => {
    const w = milestoneWorkflow(
      milestone({ milestone: { id: "m1", name: "M1", status: "approved", done: true } }),
      NOW,
    );
    expect(w.actor).toBe("nobody");
    expect(w.steps.every((s) => s.state === "done")).toBe(true);
  });

  it("GivenAnotherMilestonesInterview_WhenNoEpics_ThenItLinksThatInterview", () => {
    const w = milestoneWorkflow(
      milestone({ interview: { kind: "other", milestoneId: "m2", name: "M2" } }),
      NOW,
    );
    expect(w.action?.href).toBe("/p/medi/m/m2#milestone-interview");
  });
});

function epic(over: Partial<EpicWorkflowInput> = {}): EpicWorkflowInput {
  return {
    projectId: "medi",
    key: "MEDI-4",
    stage: "backlog",
    topLevel: true,
    blocker: null,
    tickets: { total: 0, done: 0, needsYou: 0, active: 0 },
    breakdown: null,
    questions: null,
    drafting: null,
    settings: SETTINGS,
    ...over,
  };
}

describe("epicWorkflow", () => {
  it("GivenDrafting_WhenNoDraftWaits_ThenNothingForAndyAndItSaysWhatComes", () => {
    const w = epicWorkflow(epic({ drafting: { runId: "r1", since: SINCE } }), NOW);
    expect(w).toMatchObject({ current: "draft", actor: "system" });
    expect(w.running?.href).toBe("/p/medi/runs/r1");
    expect(w.next).toContain("Needs-you");
  });

  it("GivenARedraftRunning_WhenADraftWaits_ThenItSaysRedraftingNotYourMove", () => {
    const w = epicWorkflow(
      epic({
        drafting: { runId: "r1", since: SINCE },
        breakdown: { status: "proposed", proposal: proposal(3), toUpNext: false, ticketIds: [] },
        questions: { required: 0, optional: 1 },
      }),
      NOW,
    );
    expect(w.actor).toBe("system");
    expect(w.headline).toContain("redrafting");
  });

  it("GivenRequiredQuestions_WhenDerived_ThenAndyAnswersOnTheBreakdown", () => {
    const w = epicWorkflow(
      epic({
        breakdown: { status: "proposed", proposal: proposal(3), toUpNext: false, ticketIds: [] },
        questions: { required: 2, optional: 0 },
      }),
      NOW,
    );
    expect(w).toMatchObject({ current: "answer", actor: "andy" });
    expect(w.action?.href).toBe("/p/medi/t/MEDI-4#breakdown");
  });

  it("GivenNoRequiredQuestions_WhenDerived_ThenAndyApproves", () => {
    const w = epicWorkflow(
      epic({
        breakdown: { status: "proposed", proposal: proposal(3), toUpNext: false, ticketIds: [] },
        questions: { required: 0, optional: 0 },
      }),
      NOW,
    );
    expect(w).toMatchObject({ current: "approve", actor: "andy" });
    expect(w.action?.label).toBe("Approve 3 drafted tickets");
  });

  it("GivenABlocker_WhenNoTickets_ThenItSaysWhyAndHasNoButton", () => {
    const w = epicWorkflow(
      epic({ blocker: "M1 is parked: approve it on the roadmap first." }),
      NOW,
    );
    expect(w).toMatchObject({ actor: "andy", action: null });
    expect(w.headline).toContain("parked");
  });

  it("GivenAllTicketsDoneAndWaitingForCheck_WhenDerived_ThenAndyChecksIt", () => {
    const w = epicWorkflow(
      epic({ stage: "ready_for_review", tickets: { total: 3, done: 3, needsYou: 0, active: 0 } }),
      NOW,
    );
    expect(w.action?.label).toBe("Check it and move it to Done");
    // AI-909: the epic panel's button closes it in place.
    expect(w.action?.do).toBe("done");
  });
});

function ticket(over: Partial<TicketWorkflowInput> = {}): TicketWorkflowInput {
  return {
    projectId: "medi",
    key: "MEDI-10",
    stage: "backlog",
    archived: false,
    upNext: false,
    needsAttention: false,
    advice: null,
    openQuestions: 0,
    run: null,
    pr: null,
    blockedBy: [],
    deploys: false,
    settings: SETTINGS,
    ...over,
  };
}

describe("ticketWorkflow", () => {
  // AI-1000: a held question is all it misses: the strip names it and what Accept keeps.
  it("GivenOnlyAHeldQuestionMissing_WhenComputed_ThenTheStripNamesItAndAccept", () => {
    const held = [{ id: "a1", question: "Refuse, or read the config?", recommendation: "Refuse" }];
    const advice = { headline: "A held question keeps it out of Ready", nextStep: "n", held };
    const w = ticketWorkflow(
      ticket({ needsAttention: true, advice: { ...advice, heldOnly: true } }),
      NOW,
    );
    expect(w.headline).toBe("A held question keeps it out of Ready: Refuse, or read the config?");
    expect(w.action?.label).toBe("Accept the recommendation: Refuse");
    const both = ticketWorkflow(
      ticket({ needsAttention: true, advice: { ...advice, heldOnly: false } }),
      NOW,
    );
    expect(both.action?.label).toBe("n");
  });

  it("GivenVerifyingWithAndWithoutCriteriaToCheck_WhenComputed_ThenTheNextLineSaysWhatHappens", () => {
    const checked = ticketWorkflow(
      ticket({ stage: "verifying", deploys: true, postDeployChecks: 2 }),
      NOW,
    );
    expect(checked.headline).toBe("Verifying the deployed change.");
    expect(checked.next).toContain("looks at 2 criteria on the live app");
    const none = ticketWorkflow(ticket({ stage: "verifying", deploys: true }), NOW);
    expect(none.headline).toBe("Waiting for its deploy.");
    expect(none.next).toContain("deployed, not verified");
  });

  it("GivenDoneButNotVerified_WhenComputed_ThenTheHeadlineSaysSoAndNamesTheNextStep", () => {
    const w = ticketWorkflow(
      ticket({ stage: "done", deploys: true, verification: "not_verified" }),
      NOW,
    );
    expect(w.headline).toBe("Done: deployed, not verified.");
    expect(w.next).toContain("Check it yourself if it matters");
    expect(w.actor).toBe("nobody");
    expect(ticketWorkflow(ticket({ stage: "done", verification: "verified" }), NOW).headline).toBe(
      "Done.",
    );
  });

  it("GivenIdeas_WhenDerived_ThenAndyMovesItToUpNext", () => {
    const w = ticketWorkflow(ticket(), NOW);
    expect(w).toMatchObject({ current: "refine", actor: "andy" });
    expect(w.steps.map((s) => s.key)).not.toContain("verify");
  });

  // AI-909: the button takes the step in place, so it never links back to the page it sits on.
  it("GivenABacklogOrReadyTicketWaitingOnAndy_WhenDerived_ThenTheActionTakesItsStepInPlace", () => {
    expect(ticketWorkflow(ticket(), NOW).action?.do).toBe("up_next");
    const off = { ...SETTINGS, autoRefine: false, autoBuild: false };
    expect(ticketWorkflow(ticket({ upNext: true, settings: off }), NOW).action?.do).toBe("refine");
    expect(ticketWorkflow(ticket({ stage: "ready", settings: off }), NOW).action?.do).toBe("build");
  });

  it("GivenOpenQuestions_WhenDerived_ThenAndyAnswersThem", () => {
    const w = ticketWorkflow(ticket({ openQuestions: 2 }), NOW);
    expect(w.action?.href).toBe("/p/medi/t/MEDI-10#questions");
  });

  it("GivenARunInFlight_WhenDerived_ThenTheSystemActs", () => {
    const w = ticketWorkflow(
      ticket({ stage: "in_progress", run: { runId: "r9", since: SINCE, step: "build" } }),
      NOW,
    );
    expect(w).toMatchObject({ actor: "system", running: { href: "/p/medi/runs/r9" } });
  });

  it("GivenAnOpenPrAndManualMerge_WhenInReview_ThenAndyReviewsIt", () => {
    const w = ticketWorkflow(
      ticket({
        stage: "ready_for_review",
        pr: { number: 7, url: "https://github.com/a/b/pull/7", state: "open" },
        settings: { ...SETTINGS, mergeMode: "manual" },
      }),
      NOW,
    );
    expect(w.action).toEqual({ label: "Review PR #7", href: "https://github.com/a/b/pull/7" });
  });

  it("GivenAProjectThatDeploys_WhenDerived_ThenVerifyIsAStep", () => {
    const w = ticketWorkflow(ticket({ stage: "verifying", deploys: true }), NOW);
    expect(w.current).toBe("verify");
  });
});

describe("helpers", () => {
  it("GivenMixedCounts_WhenWorded_ThenRequiredLeads", () => {
    expect(questionWords({ required: 1, optional: 0 })).toBe("1 required question");
    expect(questionWords({ required: 0, optional: 2 })).toBe("2 optional questions");
    expect(questionWords({ required: 2, optional: 1 })).toBe("2 required and 1 optional questions");
  });

  it("GivenABreakdown_WhenCounted_ThenOnlyOpenQuestionsCountByTheirPlace", () => {
    const b = {
      questionIds: ["q1", "q2", "q3"],
      proposal: proposal(1, [{ required: true }, { required: false }, { required: true }]),
    };
    expect(breakdownQuestionCounts(b, new Set(["q1", "q2"]))).toEqual({ required: 1, optional: 1 });
  });

  it("GivenRuns_WhenOneDraftsInFlight_ThenTheOldestInFlightIsReturned", () => {
    const run = (id: string, step: string, status: "running" | "succeeded", startedAt: string) =>
      ({ id, step, status, deadline: null, startedAt, createdAt: startedAt }) as const;
    expect(
      runningOf(
        [
          run("a", "plan-epic", "succeeded", "2026-12-05T05:00:00.000Z"),
          run("b", "epic-chat", "running", SINCE),
          run("c", "build", "running", "2026-12-05T05:50:00.000Z"),
        ] as never,
        ["plan-epic", "epic-chat"],
        NOW,
      ),
    ).toEqual({ runId: "b", since: SINCE });
  });

  it("GivenAnInterviewDraft_WhenFactsRead_ThenAnsweredQuestionsDontCount", () => {
    const fact = interviewDraftFact({
      proposal: {
        summary: "s",
        spec: "s",
        epics: [{ stories: [{}, {}] }] as never,
        questions: [
          { question: "A?", required: true } as never,
          { question: "B?", required: false } as never,
          "C?",
        ],
      },
      answers: [{ question: "A?", answer: "x", answeredAt: SINCE, answeredVia: "ui" }],
    });
    expect(fact).toMatchObject({ epics: 1, stories: 2, questions: { required: 0 } });
  });

  it("GivenPrEvents_WhenRead_ThenTheLatestWithItsUrl", () => {
    expect(
      latestPullRequestLink([
        {
          kind: "pr_linked",
          data: { number: 1, url: "https://github.com/o/r/pull/1", state: "closed" },
        },
        { kind: "comment", data: null },
        {
          kind: "pr_linked",
          data: { number: 2, url: "https://github.com/o/r/pull/2", state: "open" },
        },
      ] as never),
    ).toEqual({ number: 2, url: "https://github.com/o/r/pull/2", state: "open" });
    expect(latestPullRequestLink([])).toBeNull();
  });

  it("GivenANonGithubPrUrl_WhenRead_ThenNoLink", () => {
    for (const url of [
      "javascript:alert(1)",
      "http://github.com/o/r/pull/1",
      "https://evil.example/o/r/pull/1",
    ])
      expect(
        latestPullRequestLink([
          { kind: "pr_linked", data: { number: 1, url, state: "open" } },
        ] as never),
      ).toBeNull();
  });

  it("GivenAnEpicTicket_WhenSubjectWorkflowRuns_ThenItCountsOnlyTicketsUnderIt", () => {
    const base = {
      projectId: "medi",
      archived: false,
      needsAttention: false,
      needsYouReason: null,
      blockedBy: [],
      upNextRank: null,
    };
    const e = {
      ...base,
      id: "e1",
      key: "MEDI-4",
      type: "epic",
      parentId: null,
      stage: "in_progress",
      milestoneId: "m1",
    } as unknown as Ticket;
    const kids = [
      { ...base, id: "t1", key: "MEDI-5", type: "feature", parentId: "e1", stage: "done" },
      { ...base, id: "t2", key: "MEDI-6", type: "feature", parentId: "e1", stage: "in_progress" },
      { ...base, id: "t3", key: "MEDI-7", type: "feature", parentId: "other", stage: "backlog" },
    ] as unknown as Ticket[];
    const w = subjectWorkflow(
      {
        ticket: e,
        project: {
          id: "medi",
          autoRefine: true,
          autoBuild: true,
          mergeMode: null,
          deployKind: "none",
        },
        tickets: [e, ...kids],
        runs: [],
        questions: [],
        breakdown: {
          status: "approved",
          proposal: proposal(2),
          toUpNext: true,
          ticketIds: ["t1", "t2"],
          questionIds: [],
        },
        milestones: [{ id: "m1", name: "M1", status: "approved", order: 1 }],
        pr: null,
      },
      NOW,
    );
    expect(w).toMatchObject({ current: "build", actor: "system" });
    expect(w.headline).toBe("1 ticket in progress or review; 1 of 2 done.");
  });

  it("GivenAutoPlanOnAndAnEmptyEpicInTheCurrentMilestone_WhenDerived_ThenAutoPlanDraftsIt", () => {
    const e = {
      id: "e1",
      key: "MEDI-4",
      type: "epic",
      parentId: null,
      stage: "backlog",
      milestoneId: "m2",
      archived: false,
    } as unknown as Ticket;
    const input = (inOrder: boolean) => ({
      ticket: e,
      project: {
        id: "medi",
        autoRefine: true,
        autoBuild: true,
        mergeMode: null,
        deployKind: "none" as const,
        autoPlan: true,
        autoPlanState: null,
        milestonesInOrder: inOrder,
      },
      tickets: [e],
      runs: [],
      questions: [],
      breakdown: null,
      milestones: [
        { id: "m1", name: "M1", status: "approved" as const, order: 1 },
        { id: "m2", name: "M2", status: "approved" as const, order: 2 },
      ],
      pr: null,
    });
    expect(subjectWorkflow(input(false), NOW).actor).toBe("system");
    // In order, M1 (no epics, not done) is the current one: Andy drafts M2's epic himself.
    expect(subjectWorkflow(input(true), NOW).action?.label).toBe("Draft tickets");
  });
});

describe("auto-plan in the strips (AI-546)", () => {
  const plan = (starts: { target: string; at: string }[] = [], held = false) =>
    workflowSettings(
      {
        autoRefine: true,
        autoBuild: true,
        mergeMode: "all-clean",
        autoPlan: true,
        autoPlanState: { starts, held: held ? { at: SINCE, waiting: 2 } : null },
      },
      NOW,
    );

  it("GivenAutoPlanOn_WhenACurrentMilestoneHasNoEpics_ThenAutoPlanDraftsThem", () => {
    const w = milestoneWorkflow(milestone({ settings: plan(), current: true }), NOW);
    expect(w).toMatchObject({ current: "plan", actor: "system", action: null });
    expect(w.next).toMatch(/Auto-plan starts it/);
  });

  it("GivenAutoPlanOn_WhenTheMilestoneIsNotCurrent_ThenTheInterviewStaysAndysMove", () => {
    const w = milestoneWorkflow(milestone({ settings: plan(), current: false }), NOW);
    expect(w).toMatchObject({ actor: "andy", action: { label: "Interview with Claude" } });
  });

  it("GivenAutoPlanAlreadyStartedIt_WhenNothingWaits_ThenAndyStartsIt", () => {
    const started = plan([{ target: "interview:m1", at: SINCE }]);
    const w = milestoneWorkflow(milestone({ settings: started, current: true }), NOW);
    expect(w.actor).toBe("andy");
  });

  it("GivenTheCapHeldDrafts_WhenDerived_ThenAndyStartsThem", () => {
    const w = milestoneWorkflow(milestone({ settings: plan([], true), current: true }), NOW);
    expect(w.actor).toBe("andy");
  });

  it("GivenAutoPlanOn_WhenEpicsHaveNoTickets_ThenAutoPlanDraftsThemUnlessStarted", () => {
    const epics = [epicFact("MEDI-3"), epicFact("MEDI-5")];
    const w = milestoneWorkflow(milestone({ epics, settings: plan(), current: true }), NOW);
    expect(w).toMatchObject({ current: "breakdown", actor: "system", action: null });
    const one = plan([{ target: "breakdown:id-MEDI-3", at: SINCE }]);
    const w2 = milestoneWorkflow(milestone({ epics, settings: one, current: true }), NOW);
    expect(w2).toMatchObject({ actor: "andy", action: { label: "Draft tickets for MEDI-3" } });
  });

  it("GivenAutoPlanOn_WhenTheEpicPageHasNoTickets_ThenAutoPlanDraftsThem", () => {
    const w = epicWorkflow(epic({ settings: plan(), autoPlan: true }), NOW);
    expect(w).toMatchObject({ current: "draft", actor: "system", action: null });
  });
});
