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

  it("GivenNoEpics_WhenDerived_ThenPlanThisChangeOnProductIsTheMove", () => {
    const w = milestoneWorkflow(milestone(), NOW);
    expect(w).toMatchObject({ current: "plan", actor: "andy" });
    expect(w.action).toEqual({ label: "Plan this change", href: "/p/medi/product" });
    expect(w.steps.map((s) => s.state)).toEqual(["done", "current", "todo", "todo", "todo"]);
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
    const checked = ticketWorkflow(ticket({ stage: "verifying", postDeployChecks: 2 }), NOW);
    expect(checked.headline).toBe("Post-deploy check: looking at the deployed change.");
    expect(checked.next).toContain("looks at 2 criteria on the live app");
    const none = ticketWorkflow(ticket({ stage: "verifying" }), NOW);
    expect(none.headline).toBe("Waiting for its deploy.");
    expect(none.next).toContain("deployed, not verified");
  });

  it("GivenDoneButNotVerified_WhenComputed_ThenTheHeadlineSaysSoAndNamesTheNextStep", () => {
    const w = ticketWorkflow(ticket({ stage: "done", verification: "not_verified" }), NOW);
    expect(w.headline).toBe("Done: deployed, not verified.");
    expect(w.next).toContain("Check it yourself if it matters");
    expect(w.actor).toBe("nobody");
    expect(ticketWorkflow(ticket({ stage: "done", verification: "verified" }), NOW).headline).toBe(
      "Done.",
    );
  });

  it("GivenIdeas_WhenDerived_ThenAndyMovesItToUpNext", () => {
    const w = ticketWorkflow(ticket(), NOW);
    expect(w).toMatchObject({ current: "ideas", actor: "andy" });
  });

  // AI-910: Andy sees four stages; the Working step names the sub-step.
  it("GivenAnyTicket_WhenDerived_ThenTheStripShowsTheFourStages", () => {
    const w = ticketWorkflow(ticket({ upNext: true }), NOW);
    expect(w.steps.map((s) => s.label)).toEqual(["Ideas", "Up next", "Working", "Done"]);
    expect(w.current).toBe("up_next");
    expect(w.steps.find((s) => s.key === "working")?.detail).toBeUndefined();
  });

  it("GivenARefineRunOnAnUpNextTicket_WhenDerived_ThenWorkingNamesRefining", () => {
    const w = ticketWorkflow(
      ticket({ upNext: true, run: { runId: "r1", since: SINCE, step: "refine" } }),
      NOW,
    );
    expect(w.current).toBe("working");
    expect(w.steps.find((s) => s.key === "working")).toMatchObject({
      state: "current",
      detail: "Refining",
    });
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

  // AI-1495: a build whose job GitHub hasn't started must not read as Building.
  it("GivenABuildQueuedOnGitHub_WhenDerived_ThenItWaitsForARunnerUntilItsTimeCap", () => {
    const run = {
      runId: "r9",
      since: SINCE,
      step: "build",
      status: "running",
      runnerWaitSince: SINCE,
    };
    const w = ticketWorkflow(ticket({ stage: "in_progress", run }), NOW);
    expect(w).toMatchObject({
      actor: "system",
      headline: "Build waiting for a GitHub runner.",
      running: { label: "Build waiting for a GitHub runner (agent task)", since: SINCE },
    });
    expect(w.steps.find((s) => s.key === "working")?.detail).toBe("Build waiting");
    const late = ticketWorkflow(
      ticket({ stage: "in_progress", run: { ...run, deadline: SINCE } }),
      NOW,
    );
    expect(late.running?.state).toBe("stuck");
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

  it("GivenNoPr_WhenInReview_ThenAndyMovesItToDoneInPlace", () => {
    // AI-1012: no merge will move it, so the strip never promises one.
    const w = ticketWorkflow(ticket({ stage: "ready_for_review", pr: null }), NOW);
    expect(w).toMatchObject({
      actor: "andy",
      action: { label: "Move to Done", href: "/p/medi/t/MEDI-10", do: "done" },
    });
    expect(w.next).not.toContain("PR merges");
  });

  it("GivenAnUpNextTicketWhoseRefineEnded_WhenDerived_ThenItIsUpNextNotWorking", () => {
    // As on the board (isRefining): only a queued or running refine makes it Working.
    const run = { runId: "r1", since: SINCE, step: "refine" };
    const ended = ticketWorkflow(ticket({ upNext: true, run: { ...run, status: "failed" } }), NOW);
    expect(ended.current).toBe("up_next");
    const live = ticketWorkflow(ticket({ upNext: true, run: { ...run, status: "running" } }), NOW);
    expect(live.current).toBe("working");
  });

  it("GivenEachWorkingStage_WhenDerived_ThenWorkingIsCurrentWithItsSubStep", () => {
    const detail = (stage: "ready" | "in_progress" | "ready_for_review" | "verifying") => {
      const w = ticketWorkflow(ticket({ stage }), NOW);
      expect(w.current).toBe("working");
      return w.steps.find((s) => s.key === "working")?.detail;
    };
    expect(detail("ready")).toBe("Ready");
    expect(detail("in_progress")).toBe("Building");
    expect(detail("ready_for_review")).toBe("In review");
    expect(detail("verifying")).toBe("Post-deploy check");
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
      acceptanceCriteria: ["Andy steers a project from one page"],
    } as unknown as Ticket;
    const input = (inOrder: boolean, others: Ticket[] = []) => ({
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
      tickets: [e, ...others],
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

    // AI-817: an open epic with tickets already says its Done when, so auto-plan skips it.
    const covering = { ...e, id: "e2", key: "MEDI-2" };
    const child = { ...e, id: "t1", key: "MEDI-5", type: "feature", parentId: "e2" } as Ticket;
    const skipped = subjectWorkflow(input(false, [covering, child]), NOW);
    expect(skipped).toMatchObject({ actor: "andy", action: { label: "Draft tickets" } });
    expect(skipped.headline).toContain("MEDI-2 already covers its Done when");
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

  it("GivenAutoPlanOn_WhenACurrentMilestoneHasNoEpics_ThenItStaysAndysMove", () => {
    // AI-959: auto-plan no longer drafts a milestone's epics (the interview is gone).
    const w = milestoneWorkflow(milestone({ settings: plan(), current: true }), NOW);
    expect(w).toMatchObject({ actor: "andy", action: { label: "Plan this change" } });
  });

  it("GivenTheCapHeldDrafts_WhenEpicsHaveNoTickets_ThenAndyStartsThem", () => {
    const epics = [epicFact("MEDI-3")];
    const w = milestoneWorkflow(milestone({ epics, settings: plan([], true), current: true }), NOW);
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
  it("GivenOpenEpicsCoverIt_WhenTheEpicPageHasNoTickets_ThenAndySeesWhyAutoPlanSkipsIt", () => {
    // AI-817: auto-plan skips a covered epic; the strip names the epics and leaves the call to Andy.
    const w = epicWorkflow(epic({ settings: plan(), coveredBy: ["MEDI-2", "MEDI-3"] }), NOW);
    expect(w).toMatchObject({ actor: "andy", action: { label: "Draft tickets" } });
    expect(w.headline).toContain(
      "auto-plan skips it, as MEDI-2, MEDI-3 already cover its Done when",
    );
  });
});
