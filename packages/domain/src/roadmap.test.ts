import {
  InMemoryMilestoneStore,
  MILESTONES_PER_PROJECT_MAX,
  InMemoryWorkTracker,
  WAITING_BREAKDOWNS_MAX,
  type BoardTicket,
  type EpicBreakdown,
  type Run,
  type Milestone,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  MAX_ROADMAP_CHILD_EPICS,
  MAX_ROADMAP_EPIC_TICKETS,
  MAX_ROADMAP_EPICS,
  MAX_ROADMAP_PROJECTS,
  RoadmapReader,
  buildRoadmap,
  roadmapState,
  type RoadmapWorkflowFacts,
} from "./roadmap";
import { subjectWorkflow } from "./workflow-ticket";

type Over = Partial<Omit<BoardTicket, "summary">> & { summary?: Partial<BoardTicket["summary"]> };

const card = (n: number, { summary, ...over }: Over = {}, projectId = "ai"): BoardTicket =>
  ({
    id: `${projectId}-t${n}`,
    projectId,
    key: `${projectId.toUpperCase()}-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    parentId: null,
    stage: "backlog",
    rank: String(n).padStart(10, "0"),
    archived: false,
    needsAttention: false,
    blockedBy: [],
    upNextRank: null,
    acceptanceCriteria: [],
    outcome: null,
    milestoneId: null,
    risk: null,
    confidence: null,
    productImpact: null,
    architectureImpact: null,
    ...over,
    summary: { openQuestions: 0, run: null, pullRequest: null, worker: "agent", ...summary },
  }) as BoardTicket;

const epic = (n: number, over: Over = {}) => card(n, { type: "epic", ...over });
const under = (parent: number, n: number, over: Over = {}) =>
  card(n, { parentId: `ai-t${parent}`, ...over });

const PROJECT = { id: "ai", key: "AI", name: "Andy Intelligence" };

describe("roadmap (AI-193)", () => {
  it("GivenEpicsWithStories_WhenBuilt_ThenTopLevelEpicsInRankOrderWithOutcomeStateProgressAndCounts", () => {
    const tickets = [
      epic(2, {
        title: "M2",
        outcome: "Self-hosting works",
        acceptanceCriteria: ["A", "B"],
        stage: "in_progress",
      }),
      epic(1, { title: "M1", stage: "done" }),
      under(1, 10, { stage: "done" }),
      under(2, 20, { stage: "done" }),
      under(2, 21, { stage: "ready_for_review" }),
      under(2, 22, { stage: "in_progress", summary: { openQuestions: 1 } }),
      under(2, 23, { blockedBy: ["AI-24"] }),
      under(2, 24, { stage: "ready" }),
      under(2, 25, { stage: "cancelled" }),
      card(30),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets);

    expect(roadmap.epics.map((e) => [e.key, e.state])).toEqual([
      ["AI-1", "done"],
      ["AI-2", "in_progress"],
    ]);
    expect(roadmap.epics[1]).toMatchObject({
      title: "M2",
      outcome: "Self-hosting works",
      doneWhen: ["A", "B"],
      stage: "in_progress",
      progress: { done: 1, total: 5 },
      counts: { needsYou: 1, inReview: 1, inProgress: 1, blocked: 1, notStarted: 1 },
      children: [],
    });
    expect(roadmap.truncated).toBe(false);
  });

  it("GivenAChildEpic_WhenBuilt_ThenNestedOnceAndItsStoriesCountInTheParent", () => {
    const tickets = [
      epic(1),
      epic(2, { parentId: "ai-t1" }),
      epic(3, { parentId: "ai-t2" }),
      under(1, 10, { stage: "done" }),
      under(2, 20, { stage: "in_progress" }),
      under(3, 30, { stage: "done" }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets);

    expect(roadmap.epics).toHaveLength(1);
    const top = roadmap.epics[0]!;
    expect(top.progress).toEqual({ done: 2, total: 3 });
    expect(top.children.map((c) => [c.key, c.progress, c.children])).toEqual([
      ["AI-2", { done: 1, total: 2 }, []],
    ]);
  });

  it("GivenArchivedOrCancelledEpics_WhenBuilt_ThenLeftOut", () => {
    const tickets = [epic(1, { archived: true }), epic(2, { stage: "cancelled" }), epic(3)];

    expect(buildRoadmap(PROJECT, tickets).epics.map((e) => e.key)).toEqual(["AI-3"]);
  });

  // ADR-0164: the stage follows the epic's tickets, so the state is read from it.
  it.each([
    ["backlog", "not_started"],
    ["in_progress", "in_progress"],
    ["ready_for_review", "waiting_for_check"],
    ["done", "done"],
  ] as const)("GivenEpicStage%s_WhenStateRead_ThenItIs%s", (stage, expected) => {
    expect(roadmapState({ stage })).toBe(expected);
  });

  it("GivenAWorkerToPick_WhenBuilt_ThenTheStoryCountsAsNeedsYou", () => {
    const tickets = [
      epic(1),
      under(1, 10, { summary: { worker: "ask" } }),
      under(1, 11, { needsAttention: true }),
      under(1, 12, { stage: "done", needsAttention: true }),
    ];

    expect(buildRoadmap(PROJECT, tickets).epics[0]!.counts.needsYou).toBe(2);
  });

  it("GivenTooManyEpics_WhenBuilt_ThenCappedAndTruncated", () => {
    const top = Array.from({ length: MAX_ROADMAP_EPICS + 1 }, (_, i) => epic(i + 1));
    const subs = Array.from({ length: MAX_ROADMAP_CHILD_EPICS + 1 }, (_, i) =>
      epic(1000 + i, { parentId: "ai-t1" }),
    );

    const many = buildRoadmap(PROJECT, top);
    const nested = buildRoadmap(PROJECT, [epic(1), ...subs]);

    expect(many.epics).toHaveLength(MAX_ROADMAP_EPICS);
    expect(many.truncated).toBe(true);
    expect(nested.epics[0]!.children).toHaveLength(MAX_ROADMAP_CHILD_EPICS);
    expect(nested.truncated).toBe(true);
  });
});

describe("RoadmapReader (AI-193)", () => {
  async function reader(keys: string[]) {
    const tracker = new InMemoryWorkTracker();
    for (const key of keys) await tracker.createProject({ name: key, key });
    const read: string[] = [];
    const roadmaps = new RoadmapReader(tracker, {
      tickets: async (projectId) => {
        read.push(projectId);
        return [epic(1, { projectId, key: `${projectId.toUpperCase()}-1` })];
      },
    });
    return { roadmaps, read };
  }

  it("GivenOneProject_WhenRead_ThenItsBoardIsReadOnce", async () => {
    const { roadmaps, read } = await reader(["AI"]);

    const roadmap = await roadmaps.project("ai");

    expect(roadmap).toMatchObject({ projectKey: "AI", epics: [{ key: "AI-1" }] });
    expect(read).toEqual(["ai"]);
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const { roadmaps } = await reader([]);

    await expect(roadmaps.project("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("GivenProjectsTheCallerMayNotRead_WhenAllRead_ThenLeftOutAndNotRead", async () => {
    const { roadmaps, read } = await reader(["OPS", "AI", "WEB"]);

    const roadmap = await roadmaps.all(async (id) => id !== "ops");

    expect(roadmap.projects.map((p) => p.projectKey)).toEqual(["AI", "WEB"]);
    expect(read.sort()).toEqual(["ai", "web"]);
    expect(roadmap.truncated).toBe(false);
  });

  it("GivenMoreProjectsThanTheCap_WhenAllRead_ThenTheFirstByKeyAndTruncated", async () => {
    const keys = Array.from({ length: MAX_ROADMAP_PROJECTS + 1 }, (_, i) => `P${100 + i}`);
    const { roadmaps, read } = await reader(keys);

    const roadmap = await roadmaps.all(async () => true);

    expect(roadmap.projects).toHaveLength(MAX_ROADMAP_PROJECTS);
    expect(roadmap.projects[0]!.projectKey).toBe("P100");
    expect(read).toHaveLength(MAX_ROADMAP_PROJECTS);
    expect(roadmap.truncated).toBe(true);
  });
});

describe("roadmap by milestone (AI-305)", () => {
  const ms = (id: string, order: number, status: Milestone["status"] = "approved"): Milestone => ({
    id,
    projectId: "ai",
    name: id.toUpperCase(),
    outcome: `${id} works`,
    order,
    status,
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
  });

  it("GivenMilestonesWithEpics_WhenBuilt_ThenMilestonesInOrderWithSummedProgressAndEpicKeys", () => {
    const tickets = [
      epic(1, { milestoneId: "m2" }),
      epic(2, { milestoneId: "m1" }),
      epic(3, { milestoneId: "m1" }),
      epic(4),
      under(2, 20, { stage: "done" }),
      under(3, 30, { stage: "in_progress" }),
      under(1, 10, { stage: "ready_for_review" }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [ms("m2", 2, "parked"), ms("m1", 1)]);

    expect(roadmap.milestones.map((m) => [m.id, m.status, m.epicKeys])).toEqual([
      ["m1", "approved", ["AI-2", "AI-3"]],
      ["m2", "parked", ["AI-1"]],
    ]);
    expect(roadmap.milestones[0]).toMatchObject({
      name: "M1",
      outcome: "m1 works",
      done: false,
      progress: { done: 1, total: 2 },
      counts: { inProgress: 1 },
    });
    expect(roadmap.noMilestone).toEqual(["AI-4"]);
    expect(roadmap.epics.map((e) => e.key)).toEqual(["AI-1", "AI-2", "AI-3", "AI-4"]);
  });

  it.each([
    ["approved", ["done", "done"], true],
    ["approved", ["done", "in_progress"], false],
    ["parked", ["done"], false],
    ["not_reviewed", ["done"], false],
  ] as const)("GivenA%sMilestoneWithEpics%j_WhenBuilt_ThenDoneIs%s", (status, stages, expected) => {
    const tickets = stages.map((stage, i) => epic(i + 1, { stage, milestoneId: "m1" }));

    expect(buildRoadmap(PROJECT, tickets, [ms("m1", 1, status)]).milestones[0]!.done).toBe(
      expected,
    );
  });

  it("GivenAnApprovedMilestoneWithNoEpic_WhenBuilt_ThenItIsNotDone", () => {
    expect(buildRoadmap(PROJECT, [], [ms("m1", 1)]).milestones[0]!.done).toBe(false);
  });

  it("GivenAnEpicNamingAMissingMilestone_WhenBuilt_ThenItIsUnderNoMilestone", () => {
    const roadmap = buildRoadmap(PROJECT, [epic(1, { milestoneId: "gone" })], [ms("m1", 1)]);

    expect(roadmap.noMilestone).toEqual(["AI-1"]);
    expect(roadmap.milestones[0]!.epicKeys).toEqual([]);
  });

  it("GivenAMilestoneStore_WhenAProjectIsRead_ThenItsMilestonesAreReadOnce", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI" });
    const store = new InMemoryMilestoneStore();
    await store.create(ms("m1", 1));
    let lists = 0;
    const roadmaps = new RoadmapReader(
      tracker,
      { tickets: async () => [epic(1, { milestoneId: "m1" })] },
      { list: async (id) => (lists++, store.list(id)) },
    );

    const roadmap = await roadmaps.project("ai");

    expect(roadmap.milestones.map((m) => m.epicKeys)).toEqual([["AI-1"]]);
    expect(lists).toBe(1);
  });
});

describe("roadmap milestone cap (AI-305)", () => {
  const ms = (i: number): Milestone => ({
    id: `m${i}`,
    projectId: "ai",
    name: `M${i}`,
    outcome: `M${i} works`,
    order: i,
    status: "approved",
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
  });

  it("GivenAListAtTheCap_WhenAnEpicNamesAnUnlistedMilestone_ThenItIsLeftOutOfNoMilestoneAndTruncated", () => {
    const listed = Array.from({ length: MILESTONES_PER_PROJECT_MAX }, (_, i) => ms(i));
    const tickets = [epic(1, { milestoneId: "past-the-cap" }), epic(2)];

    const roadmap = buildRoadmap(PROJECT, tickets, listed);

    expect(roadmap.noMilestone).toEqual(["AI-2"]);
    expect(roadmap.truncated).toBe(true);
  });

  it("GivenAListUnderTheCap_WhenAnEpicNamesAMissingMilestone_ThenItIsUnderNoMilestone", () => {
    const roadmap = buildRoadmap(PROJECT, [epic(1, { milestoneId: "gone" })], [ms(1)]);

    expect(roadmap.noMilestone).toEqual(["AI-1"]);
    expect(roadmap.truncated).toBe(false);
  });
});

describe("roadmap child epics and milestones (AI-305)", () => {
  const m1: Milestone = {
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "M1 works",
    order: 1,
    status: "approved",
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
  };

  it("GivenAChildEpicUnderAMilestonesEpic_WhenBuilt_ThenItsTicketsCountInTheMilestoneAndItIsNoRow", () => {
    const tickets = [
      epic(1, { milestoneId: "m1" }),
      // A stale id on a child epic is ignored: only the top-level epic's counts (ADR-0131).
      epic(2, { parentId: "ai-t1", stage: "ready", milestoneId: "other" }),
      under(2, 20, { stage: "done" }),
      under(2, 21, { stage: "in_progress" }),
      under(1, 10, { stage: "ready" }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [m1]);

    expect(roadmap.milestones[0]).toMatchObject({
      epicKeys: ["AI-1"],
      progress: { done: 1, total: 3 },
      counts: { inProgress: 1, notStarted: 1 },
    });
    expect(roadmap.noMilestone).toEqual([]);
    expect(roadmap.truncated).toBe(false);
  });
  it("GivenScoredTickets_WhenBuilt_ThenEachEpicAndMilestoneCarriesTheHighestAttention", () => {
    const tickets = [
      epic(1, { milestoneId: "m1" }),
      epic(2, { parentId: "ai-t1", stage: "ready" }),
      under(2, 20, { risk: "high" }),
      under(1, 10, { risk: "low" }),
      under(1, 11, { risk: "high", stage: "cancelled" }),
      epic(3, { milestoneId: "m1" }),
      under(3, 30, { productImpact: "medium" }),
      epic(4),
      under(4, 40),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [m1]);

    const byKey = new Map(roadmap.epics.map((e) => [e.key, e]));
    expect(byKey.get("AI-1")!.attention).toBe("high");
    expect(byKey.get("AI-1")!.children[0]!.attention).toBe("high");
    expect(byKey.get("AI-3")!.attention).toBe("medium");
    expect(byKey.get("AI-4")!.attention).toBeNull();
    expect(roadmap.milestones[0]!.attention).toBe("high");
  });

  it("GivenNoScoredTicket_WhenBuilt_ThenTheMilestonesAttentionIsNull", () => {
    const roadmap = buildRoadmap(PROJECT, [epic(1, { milestoneId: "m1" }), under(1, 10)], [m1]);
    expect(roadmap.milestones[0]!.attention).toBeNull();
    expect(buildRoadmap(PROJECT, [], [m1]).milestones[0]!.attention).toBeNull();
  });
});

describe("roadmap milestone case and effort (ADR-0149, AI-365)", () => {
  const ms = (over: Partial<Milestone> = {}): Milestone => ({
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "Works",
    order: 1,
    status: "not_reviewed",
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
    ...over,
  });
  const CASE = { serves: "Andy", expectedReturn: "Less waiting.", cheapestTest: "A sketch." };

  it("GivenAMilestoneWithACase_WhenBuilt_ThenItsCaseIsShown", () => {
    const roadmap = buildRoadmap(PROJECT, [], [ms({ case: CASE })]);

    expect(roadmap.milestones[0]!.case).toEqual(CASE);
  });

  it("GivenAMilestoneWithoutACase_WhenBuilt_ThenItsCaseIsNull", () => {
    expect(buildRoadmap(PROJECT, [], [ms()]).milestones[0]!.case).toBeNull();
  });

  it("GivenAMilestoneWithASpec_WhenBuilt_ThenItsSpecIsShown_AndNullWithout", () => {
    expect(buildRoadmap(PROJECT, [], [ms({ spec: "## Goal" })]).milestones[0]!.spec).toBe(
      "## Goal",
    );
    expect(buildRoadmap(PROJECT, [], [ms()]).milestones[0]!.spec).toBeNull();
  });

  it("GivenTicketsOfSeveralSizesUnderItsEpics_WhenBuilt_ThenEffortCountsThemBySizeWithoutCancelledOrEpics", () => {
    const tickets = [
      epic(1, { milestoneId: "m1", size: "L" }),
      epic(2, { milestoneId: "m1" }),
      epic(3, { parentId: "ai-t2" }),
      epic(4),
      under(1, 10, { size: "S" }),
      under(1, 11, { size: "M", stage: "done" }),
      under(2, 20, { size: "M" }),
      under(2, 21, { size: "L", stage: "cancelled" }),
      under(3, 30, { size: null }),
      under(4, 40, { size: "L" }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [ms()]);

    expect(roadmap.milestones[0]!.effort).toEqual({
      tickets: 4,
      sizes: { S: 1, M: 2, L: 0, unsized: 1 },
    });
  });

  it("GivenAMilestoneWithNoEpics_WhenBuilt_ThenEffortIsZero", () => {
    expect(buildRoadmap(PROJECT, [], [ms()]).milestones[0]!.effort).toEqual({
      tickets: 0,
      sizes: { S: 0, M: 0, L: 0, unsized: 0 },
    });
  });
});

describe("roadmap workflow strips (AI-536)", () => {
  const ms = (id: string, status: Milestone["status"] = "approved"): Milestone => ({
    id,
    projectId: "ai",
    name: id.toUpperCase(),
    outcome: `${id} works`,
    order: Number(id.slice(1)),
    status,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const NOW = new Date("2026-12-05T06:00:00.000Z");
  const draftRun = {
    id: "r1",
    ticketId: "ai-t1",
    step: "plan-epic",
    status: "running",
    deadline: null,
    startedAt: "2026-12-05T05:58:00.000Z",
    createdAt: "2026-12-05T05:58:00.000Z",
  } as unknown as Run;
  const waiting = {
    epicId: "ai-t2",
    status: "proposed",
    proposal: {
      summary: "s",
      tickets: [{}, {}, {}],
      questions: [{ required: true }, { required: false }],
    },
    questionIds: ["q1", "q2"],
  } as unknown as EpicBreakdown;

  it("GivenFacts_WhenBuilt_ThenEachMilestoneHasAStripWithRunsAndQuestions", () => {
    const tickets = [epic(1, { milestoneId: "m1" }), epic(2, { milestoneId: "m1" })];
    const roadmap = buildRoadmap(
      PROJECT,
      tickets,
      [ms("m1"), ms("m2", "not_reviewed")],
      undefined,
      { active: [draftRun], breakdowns: [waiting], openQuestionIds: new Set(["q1", "q2"]) },
      NOW,
    );
    const [m1, m2] = roadmap.milestones;
    expect(m1!.workflow).toMatchObject({
      current: "breakdown",
      actor: "andy",
      action: { label: "Answer 1 required question on AI-2", href: "/p/ai/t/AI-2#breakdown" },
      running: { label: "Claude is drafting tickets for AI-1", href: "/p/ai/runs/r1" },
      questions: { required: 1, optional: 1 },
    });
    expect(m2!.workflow).toMatchObject({ current: "approve", actor: "andy" });
  });

  it("GivenAWaitingBreakdownReadAtItsCap_WhenBuilt_ThenNoStripRatherThanAWrongMove", () => {
    const many = Array.from({ length: WAITING_BREAKDOWNS_MAX }, (_, i) => ({
      ...waiting,
      epicId: `other-${i}`,
    }));
    const roadmap = buildRoadmap(
      PROJECT,
      [epic(1, { milestoneId: "m1" })],
      [ms("m1")],
      undefined,
      { active: [], breakdowns: many, openQuestionIds: new Set() },
      NOW,
    );
    expect(roadmap.milestones[0]!.workflow).toBeNull();
  });

  it("GivenAutoPlanOn_WhenBuilt_ThenOnlyItsCurrentMilestonesSayAutoPlanDrafts", () => {
    const facts = { active: [], breakdowns: [], openQuestionIds: new Set<string>() };
    const build = (milestonesInOrder: boolean) =>
      buildRoadmap(
        { ...PROJECT, autoPlan: true, autoPlanState: null, milestonesInOrder },
        // Each has an epic with no tickets: auto-plan drafts its breakdown on a current one.
        [epic(1, { milestoneId: "m1" }), epic(2, { milestoneId: "m2" })],
        [ms("m1"), ms("m2")],
        undefined,
        facts,
        NOW,
      ).milestones.map((m) => m.workflow?.actor);
    // Without order every open milestone is current; in order, only the first.
    expect(build(false)).toEqual(["system", "system"]);
    expect(build(true)).toEqual(["system", "andy"]);
  });

  it("GivenNoFacts_WhenBuilt_ThenNoStrip", () => {
    expect(buildRoadmap(PROJECT, [], [ms("m1")]).milestones[0]!.workflow).toBeNull();
  });

  it("GivenTheReader_WhenOnlyUnapprovedMilestones_ThenFactsArentRead_AndAFailedReadCostsOnlyTheStrip", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI" });
    let list = [ms("m1", "not_reviewed")];
    let reads = 0;
    let fail = false;
    const reader = new RoadmapReader(
      tracker,
      { tickets: async () => [] },
      { list: async () => list },
      null,
      {
        runs: {
          listActive: async () => {
            reads += 1;
            if (fail) throw new Error("down");
            return [];
          },
        },
        breakdowns: null,
        tracker: { listQuestions: async () => [] },
      },
    );
    expect((await reader.project("ai")).milestones[0]!.workflow?.current).toBe("approve");
    expect(reads).toBe(0);
    list = [ms("m1")];
    expect((await reader.project("ai")).milestones[0]!.workflow?.current).toBe("plan");
    expect(reads).toBe(1);
    fail = true;
    expect((await reader.project("ai")).milestones[0]!.workflow).toBeNull();
  });
});

describe("roadmap cost (AI-456)", () => {
  const ms = (id: string, order: number): Milestone => ({
    id,
    projectId: "ai",
    name: id.toUpperCase(),
    outcome: `${id} works`,
    order,
    status: "approved",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const cost = (paidCostUsd: number, subscriptionCostUsd: number, unknownRuns = 0) => ({
    paidCostUsd,
    subscriptionCostUsd,
    tokensIn: 1000,
    tokensOut: 100,
    completedRuns: 1 + unknownRuns,
    unknownRuns,
  });

  it("GivenTicketsWithStoredTotals_WhenBuilt_ThenEachEpicAndMilestoneSumsThem_CancelledLeftOut", () => {
    const tickets = [
      epic(1, { milestoneId: "m1" }),
      epic(2, { milestoneId: "m1" }),
      epic(3, { parentId: "ai-t1" }),
      under(1, 10, { stage: "done", summary: { cost: cost(0.5, 1) } }),
      under(1, 11, { stage: "cancelled", summary: { cost: cost(9, 9) } }),
      under(3, 30, { summary: { cost: cost(0, 2, 1) } }),
      under(2, 20, { summary: { cost: cost(0.25, 0) } }),
      under(2, 21, { summary: { cost: null } }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [ms("m1", 1)]);

    // The child epic's ticket counts in its parent, as progress does.
    expect(roadmap.epics[0]!.cost).toEqual({
      paidCostUsd: 0.5,
      subscriptionCostUsd: 3,
      tokensIn: 2000,
      tokensOut: 200,
      completedRuns: 3,
      unknownRuns: 1,
      partial: false,
    });
    expect(roadmap.epics[0]!.children[0]!.cost).toMatchObject({ subscriptionCostUsd: 2 });
    expect(roadmap.milestones[0]!.cost).toEqual({
      paidCostUsd: 0.75,
      subscriptionCostUsd: 3,
      tokensIn: 3000,
      tokensOut: 300,
      completedRuns: 4,
      unknownRuns: 1,
      partial: false,
    });
  });

  it("GivenATicketWhoseTotalsWereNotRead_WhenBuilt_ThenItsEpicAndMilestoneSayPartial", () => {
    const tickets = [
      epic(1, { milestoneId: "m1" }),
      epic(2, { milestoneId: "m1" }),
      under(1, 10, { summary: { cost: null, costMissing: true } }),
      under(2, 20, { summary: { cost: cost(1, 0) } }),
    ];

    const roadmap = buildRoadmap(PROJECT, tickets, [ms("m1", 1)]);

    expect(roadmap.epics.map((e) => e.cost.partial)).toEqual([true, false]);
    expect(roadmap.milestones[0]!.cost).toMatchObject({ paidCostUsd: 1, partial: true });
  });

  it("GivenNoCostOnTheBoardRead_WhenBuilt_ThenCostIsZeroAndNotPartial", () => {
    const roadmap = buildRoadmap(PROJECT, [epic(1), under(1, 10)]);

    expect(roadmap.epics[0]!.cost).toMatchObject({ completedRuns: 0, partial: false });
  });
});

describe("roadmap estimates (AI-457)", () => {
  const model = {
    S: null,
    M: { lowUsd: 2, highUsd: 4, samples: 5, from: "project" as const },
    L: null,
  };
  const ms: Milestone = {
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "m1 works",
    order: 1,
    status: "approved",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const tickets = [
    epic(1, { milestoneId: "m1" }),
    epic(2, { milestoneId: "m1" }),
    under(1, 10, { size: "M" }),
    under(1, 11, { size: "M", stage: "done" }),
    under(1, 12),
    under(2, 20, { size: "M" }),
  ];

  it("GivenASizeRange_WhenBuilt_ThenEachEpicAndMilestoneSaysWhatIsLeft_AndTheRangesComeBack", () => {
    const roadmap = buildRoadmap(PROJECT, tickets, [ms], model);

    expect(roadmap.estimates).toEqual(model);
    expect(roadmap.epics[0]!.estimate).toEqual({
      remainingLowUsd: 2,
      remainingHighUsd: 4,
      estimatedTickets: 1,
      unestimatedTickets: 1,
    });
    expect(roadmap.milestones[0]!.estimate).toEqual({
      remainingLowUsd: 4,
      remainingHighUsd: 8,
      estimatedTickets: 2,
      unestimatedTickets: 1,
    });
  });

  it("GivenNoRanges_WhenBuilt_ThenNothingIsEstimated", () => {
    const roadmap = buildRoadmap(PROJECT, tickets, [ms]);

    expect(roadmap.epics[0]!.estimate).toMatchObject({ estimatedTickets: 0, remainingHighUsd: 0 });
  });
});

describe("roadmap Plan tree: epic tickets and strips (AI-620)", () => {
  const NOW = new Date("2026-12-07T18:00:00.000Z");
  const m1: Milestone = {
    id: "m1",
    projectId: "ai",
    name: "M1",
    outcome: "m1 works",
    order: 1,
    status: "approved",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const facts = (over: Partial<RoadmapWorkflowFacts> = {}): RoadmapWorkflowFacts => ({
    active: [],
    breakdowns: [],
    openQuestionIds: new Set(),
    ...over,
  });

  it("GivenAnEpicWithTickets_WhenBuilt_ThenItsOwnTicketsInRankOrderWithTheirCurrentStep", () => {
    const tickets = [
      epic(1, { milestoneId: "m1", stage: "in_progress" }),
      under(1, 12, { stage: "ready_for_review" }),
      under(1, 11, { stage: "in_progress", summary: { openQuestions: 2 } }),
      under(1, 13, { stage: "cancelled" }),
      under(1, 14, { archived: true }),
      epic(5, { parentId: "ai-t1" }),
      under(5, 50, { stage: "done" }),
    ];
    const roadmap = buildRoadmap(PROJECT, tickets, [m1], undefined, facts(), NOW);
    const e = roadmap.epics[0]!;
    expect(e.tickets).toEqual([
      {
        key: "AI-11",
        title: "Ticket 11",
        stage: "in_progress",
        size: null,
        step: { key: "working", label: "Working: Building" },
        actor: "andy",
        headline: "Waits on 2 questions.",
        needsYou: true,
      },
      expect.objectContaining({
        key: "AI-12",
        step: { key: "working", label: "Working: In review" },
      }),
    ]);
    // The child epic lists its own; the parent doesn't repeat them.
    expect(e.children[0]!.tickets.map((t) => [t.key, t.step.key, t.actor])).toEqual([
      ["AI-50", "done", "nobody"],
    ]);
  });

  it("GivenFacts_WhenBuilt_ThenEachEpicHasTheStripStatusGivesIt", () => {
    const tickets = [epic(1, { milestoneId: "m1" }), epic(2, { milestoneId: "m1" })];
    const breakdown = {
      epicId: "ai-t2",
      status: "proposed",
      proposal: { summary: "s", tickets: [{}, {}], questions: [{ required: true }] },
      questionIds: ["q1"],
    } as unknown as EpicBreakdown;
    const roadmap = buildRoadmap(
      PROJECT,
      tickets,
      [m1],
      undefined,
      facts({ breakdowns: [breakdown], openQuestionIds: new Set(["q1"]) }),
      NOW,
    );
    const [one, two] = roadmap.epics;
    expect(one!.workflow).toMatchObject({ current: "draft", actor: "andy" });
    expect(two!.workflow).toMatchObject({
      current: "answer",
      actor: "andy",
      action: { href: "/p/ai/t/AI-2#breakdown" },
      questions: { required: 1, optional: 0 },
    });
    const status = subjectWorkflow(
      {
        ticket: tickets[1]!,
        project: {
          ...PROJECT,
          autoRefine: true,
          autoBuild: false,
          mergeMode: null,
          deployKind: "none",
        },
        tickets,
        runs: [],
        questions: [{ id: "q1", status: "open" }],
        breakdown,
        milestones: [m1],
        pr: null,
      },
      NOW,
    );
    expect(two!.workflow).toEqual(status);
  });

  it("GivenASentBackBreakdown_WhenBuilt_ThenTheRoadmapReadsNoDraft_WhereStatusSaysSentBack", () => {
    // The roadmap reads only waiting breakdowns (`listWaiting`), so a rejected one is unknown to it.
    const tickets = [epic(1, { milestoneId: "m1" })];
    const roadmap = buildRoadmap(PROJECT, tickets, [m1], undefined, facts(), NOW);
    expect(roadmap.epics[0]!.workflow).toMatchObject({
      current: "draft",
      headline: "No tickets yet: nothing drafts.",
    });
    const status = subjectWorkflow(
      {
        ticket: tickets[0]!,
        project: {
          ...PROJECT,
          autoRefine: true,
          autoBuild: false,
          mergeMode: null,
          deployKind: "none",
        },
        tickets,
        runs: [],
        questions: [],
        breakdown: { status: "rejected" } as unknown as EpicBreakdown,
        milestones: [m1],
        pr: null,
      },
      NOW,
    );
    expect(status.headline).toBe("Sent back: no draft waits.");
  });

  it("GivenNoFacts_WhenBuilt_ThenEpicStripsAreNull_ButTicketStepsStillShow", () => {
    const roadmap = buildRoadmap(PROJECT, [epic(1), under(1, 2)], [], undefined, null, NOW);
    expect(roadmap.epics[0]!.workflow).toBeNull();
    expect(roadmap.epics[0]!.tickets.map((t) => t.step.key)).toEqual(["ideas"]);
  });

  it("GivenMoreTicketsThanTheCap_WhenBuilt_ThenCappedAndTruncated", () => {
    const kids = Array.from({ length: MAX_ROADMAP_EPIC_TICKETS + 1 }, (_, i) => under(1, i + 2));
    const roadmap = buildRoadmap(PROJECT, [epic(1), ...kids]);
    expect(roadmap.epics[0]!.tickets).toHaveLength(MAX_ROADMAP_EPIC_TICKETS);
    expect(roadmap.epics[0]!.progress.total).toBe(MAX_ROADMAP_EPIC_TICKETS + 1);
    expect(roadmap.truncated).toBe(true);
  });
});
