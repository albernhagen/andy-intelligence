import {
  Assumption,
  InMemoryWorkTracker,
  compareRanks,
  type RefineGap,
  type RefineOutput,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_OPEN_QUESTIONS_PER_TICKET,
  RefineGate,
  earsFills,
  isReadyRepair,
  planGaps,
  readyRepairFills,
  readyRepairReason,
  refineChatFills,
  refineFills,
  shouldAsk,
} from "./refine-gate";
import { keptTouches, touchesOnlyProtected } from "./protected-route";

const gap = (question: string, over: Partial<RefineGap> = {}): RefineGap => ({
  question,
  assumption: `assume ${question}`,
  options: [],
  context: "Context for the question.",
  recommendation: { answer: "yes", reason: "the simplest" },
  cost: "reversible",
  confidence: "sure",
  urgency: "normal",
  ...over,
});
const costly = (q: string) => gap(q, { cost: "scope" });
const room = { openOnTicket: 0, openedToday: 0, dailyCap: 5 };

describe("shouldAsk", () => {
  it.each([
    ["reversible", "sure", false],
    ["reversible", "unsure", true],
    ["direction", "sure", true],
    ["scope", "sure", true],
    ["trust", "sure", true],
    ["spend", "unsure", true],
  ] as const)("GivenCost%sAndConfidence%s_WhenRated_ThenAskIs%s", (cost, confidence, ask) => {
    expect(shouldAsk({ cost, confidence })).toBe(ask);
  });
});

describe("planGaps", () => {
  it("GivenSureCheapGaps_WhenPlanned_ThenAllAreAssumptionsAndNoneMarkedDemoted", () => {
    const plan = planGaps([gap("a"), gap("b")], room);
    expect(plan.questions).toEqual([]);
    expect(plan.assumptions.map((a) => a.demotedBy)).toEqual([null, null]);
  });

  it("GivenFourQuestionWorthyGaps_WhenPlanned_ThenThreeAskedAndTheRestDemotedByTheTicketCap", () => {
    const plan = planGaps(["a", "b", "c", "d"].map(costly), room);
    expect(plan.questions).toHaveLength(MAX_OPEN_QUESTIONS_PER_TICKET);
    expect(plan.assumptions.map((a) => [a.gap.question, a.demotedBy])).toEqual([
      ["d", "ticket_cap"],
    ]);
  });

  it("GivenOpenQuestionsOnTheTicket_WhenPlanned_ThenTheyCountAgainstTheTicketCap", () => {
    const plan = planGaps(["a", "b"].map(costly), { ...room, openOnTicket: 2 });
    expect(plan.questions.map((q) => q.question)).toEqual(["a"]);
  });

  it("GivenADailyCapNearlyReached_WhenPlanned_ThenExtrasAreDemotedByTheDailyCap", () => {
    const plan = planGaps(["a", "b"].map(costly), { ...room, openedToday: 4 });
    expect(plan.questions.map((q) => q.question)).toEqual(["a"]);
    expect(plan.assumptions[0]).toMatchObject({ demotedBy: "daily_cap" });
  });

  it("GivenACapOfZero_WhenPlanned_ThenNothingIsAsked", () => {
    expect(planGaps([costly("a")], { ...room, dailyCap: 0 }).questions).toEqual([]);
  });

  it("GivenCostlyAfterUnsureCheapGaps_WhenSlotsRunOut_ThenCostlyOnesAreAskedFirst", () => {
    const unsure = (q: string) => gap(q, { confidence: "unsure" });
    const plan = planGaps([unsure("cheap"), costly("big")], { ...room, dailyCap: 1 });
    expect(plan.questions.map((q) => q.question)).toEqual(["big"]);
  });
});

describe("refineFills scores", () => {
  const empty = {
    type: "feature",
    size: "S",
    body: "b",
    outOfScope: ["x"],
    touches: ["y"],
    acceptanceCriteria: ["z"],
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    productImpact: null,
    productImpactReason: null,
    architectureImpact: null,
    architectureImpactReason: null,
  } as unknown as Ticket;
  const output = {
    risk: "high",
    riskReason: "touches auth",
    confidence: "medium",
    confidenceReason: "one guess",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
  } as RefineOutput;

  it("GivenNoScores_WhenFilled_ThenRiskAndConfidenceComeWithTheirReasons", () => {
    expect(refineFills(empty, output)).toMatchObject({
      risk: "high",
      riskReason: "touches auth",
      confidence: "medium",
      confidenceReason: "one guess",
      productImpact: "low",
      productImpactReason: "no user notices it",
      architectureImpact: "low",
      architectureImpactReason: "inside one component",
    });
  });

  it("GivenASetRisk_WhenFilled_ThenRiskAndItsReasonStayAndConfidenceIsStillFilled", () => {
    const fills = refineFills({ ...empty, risk: "low", riskReason: "mine" }, output);
    expect(fills).not.toHaveProperty("risk");
    expect(fills).not.toHaveProperty("riskReason");
    expect(fills).toMatchObject({ confidence: "medium" });
  });

  it("GivenASetConfidence_WhenFilled_ThenConfidenceAndItsReasonStay", () => {
    const fills = refineFills({ ...empty, confidence: "high", confidenceReason: "mine" }, output);
    expect(fills).not.toHaveProperty("confidence");
    expect(fills).not.toHaveProperty("confidenceReason");
  });
});

describe("refineFills postDeployCriteria (ADR-0270)", () => {
  const ticket = (over: Partial<Ticket>) =>
    ({
      type: "feature",
      size: "S",
      body: "b",
      outOfScope: [],
      touches: [],
      acceptanceCriteria: ["WHEN Andy opens / the app shall show the sign-in page", "logs it"],
      risk: "low",
      confidence: "high",
      outcome: null,
      postDeployCriteria: null,
      ...over,
    }) as unknown as Ticket;
  const output = (marks: string[] | null) =>
    ({
      acceptanceCriteria: ["proposed"],
      postDeployCriteria: marks,
    }) as RefineOutput;

  it("GivenAnUnjudgedTicket_WhenFilled_ThenOnlyMarksNamingItsCriteriaWordForWordAreKept", () => {
    const fills = refineFills(
      ticket({}),
      output([" WHEN Andy opens / the app shall show the sign-in page", "a paraphrase"]),
    );
    expect(fills.postDeployCriteria).toEqual([
      "WHEN Andy opens / the app shall show the sign-in page",
    ]);
  });

  it("GivenNoCriteriaOnTheTicket_WhenFilled_ThenMarksAreMatchedToRefinesOwnCriteria", () => {
    const fills = refineFills(ticket({ acceptanceCriteria: [] }), output(["proposed"]));
    expect(fills.postDeployCriteria).toEqual(["proposed"]);
  });

  it("GivenAMarkedCriterionTooLongToTick_WhenFilled_ThenItIsLeftOut", () => {
    const long = "x".repeat(2001);
    const fills = refineFills(
      ticket({ acceptanceCriteria: [long, "logs it"] }),
      output([long, "logs it"]),
    );
    expect(fills.postDeployCriteria).toEqual(["logs it"]);
  });

  it("GivenAJudgedTicketOrAnOlderResult_WhenFilled_ThenTheMarksStay", () => {
    expect(refineFills(ticket({ postDeployCriteria: [] }), output(["logs it"]))).not.toHaveProperty(
      "postDeployCriteria",
    );
    expect(refineFills(ticket({}), output(null))).not.toHaveProperty("postDeployCriteria");
  });

  it("GivenAChatProposal_WhenApplied_ThenItsMarksAreWrittenAgainstItsCriteria", () => {
    const fills = refineChatFills({
      ...output(["proposed", "gone"]),
      acceptanceCriteria: ["proposed"],
    });
    expect(fills.postDeployCriteria).toEqual(["proposed"]);
  });
});

describe("readyRepairFills (AI-924)", () => {
  const ticket = (over: Partial<Ticket>) =>
    ({
      type: "feature",
      size: "M",
      sizeReason: null,
      acceptanceCriteria: ["It works", "WHEN used, the app shall log it"],
      postDeployCriteria: null,
      ...over,
    }) as unknown as Ticket;
  const output = (over: Partial<RefineOutput> = {}) =>
    ({
      size: "S",
      sizeReason: "One small module.",
      acceptanceCriteria: ["WHEN used, the app shall work", "WHEN used, the app shall log it"],
      postDeployCriteria: ["WHEN used, the app shall work"],
      ...over,
    }) as RefineOutput;

  it("GivenAMissingSizeReasonAndNonEarsCriteria_WhenFilled_ThenItRewritesThoseAndClearsTheMarker", () => {
    expect(readyRepairFills(ticket({}), output())).toEqual({
      size: "S",
      sizeReason: "One small module.",
      acceptanceCriteria: ["WHEN used, the app shall work", "WHEN used, the app shall log it"],
      postDeployCriteria: ["WHEN used, the app shall work"],
      sentBackReason: null,
    });
  });

  it("GivenProposedCriteriaNotAllInEars_WhenFilled_ThenTheTicketsCriteriaStay", () => {
    const fills = readyRepairFills(ticket({}), output({ acceptanceCriteria: ["Still vague"] }));
    expect(fills).not.toHaveProperty("acceptanceCriteria");
  });

  it("GivenNothingTheChecklistMisses_WhenFilled_ThenOnlyTheMarkerClears", () => {
    const ready = ticket({ sizeReason: "Mine.", acceptanceCriteria: ["WHEN x, it shall y"] });
    expect(readyRepairFills(ready, output())).toEqual({ sentBackReason: null });
  });

  it("GivenAutopilotsReason_WhenChecked_ThenOnlyItsOwnTaskRepairsAndItFitsTheField", () => {
    const long = Array.from({ length: 40 }, () => "size justification");
    const reason = readyRepairReason(long, "run-7");
    expect(reason.length).toBeLessThanOrEqual(300);
    expect(isReadyRepair(reason, "run-7")).toBe(true);
    // A marker left by a task that failed doesn't let a later refine rewrite fields.
    expect(isReadyRepair(reason, "run-8")).toBe(false);
    expect(isReadyRepair(readyRepairReason(["size justification"]), "run-7")).toBe(false);
    expect(isReadyRepair("Its build failed its checks twice: x", "run-7")).toBe(false);
    expect(isReadyRepair(null, "run-7")).toBe(false);
  });
});

describe("RefineGate criteria not in EARS form (AI-818)", () => {
  const at = "2026-12-10T09:00:00.000Z";
  const output = (acceptanceCriteria: string[], gaps: RefineGap[] = []): RefineOutput => ({
    summary: "s",
    type: "feature",
    size: "S",
    sizeReason: "One module.",
    risk: "low",
    riskReason: "r",
    confidence: "high",
    confidenceReason: "r",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
    outOfScope: [],
    touches: [],
    body: null,
    acceptanceCriteria,
    postDeployCriteria: null,
    epicOutcome: null,
    outcome: "ready",
    reason: "Nothing more to ask",
    children: [],
    gaps,
  });

  async function setup() {
    let ms = Date.parse(at);
    const clock = () => new Date(ms++);
    const tracker = new InMemoryWorkTracker(clock);
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    await tracker.updateProject(project.id, { dailyQuestionCap: 5 });
    const made = await tracker.createTicket(
      project.id,
      { title: "Board", type: "feature" },
      "andy",
    );
    await tracker.updateTicket(
      project.id,
      made.id,
      {
        fields: {
          upNextRank: "0000000001",
          size: "S",
          sizeReason: "Mine.",
          body: "Log each use.",
          acceptanceCriteria: ["It logs", "WHEN used, the app shall work"],
        },
      },
      "system",
    );
    const run = { id: "run-1", projectId: project.id, ticketId: made.id, createdAt: at } as Run;
    const gate = new RefineGate(tracker, clock);
    const ticket = async () => (await tracker.getTicket(project.id, made.id))!;
    return { tracker, gate, run, ticket };
  }

  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

  it("GivenNonEarsCriteriaAndNothingToAsk_WhenRefineEnds_ThenTheyAreRewrittenAndTheTicketIsReady", async () => {
    const t = await setup();
    const rewritten = ["WHEN used, the app shall log it", "WHEN used, the app shall work"];
    await t.gate.apply(t.run, output(rewritten));
    expect(await t.ticket()).toMatchObject({
      stage: "ready",
      acceptanceCriteria: rewritten,
      needsAttention: false,
      dorStatus: "met",
    });
    // Andy's old wording stays recoverable in the ticket's history.
    const events = await t.tracker.listEvents((await t.ticket()).projectId, (await t.ticket()).id);
    expect(events.some((e) => JSON.stringify(e.data).includes("It logs"))).toBe(true);
  });

  it("GivenFewerProposedCriteriaThanTheTicketHas_WhenRefineEnds_ThenTheOriginalsStay", async () => {
    const t = await setup();
    await t.gate.apply(t.run, output(["WHEN used, the app shall log it"]));
    expect((await t.ticket()).acceptanceCriteria).toEqual([
      "It logs",
      "WHEN used, the app shall work",
    ]);
  });

  it("GivenAPostDeployMarkOnARewrittenCriterion_WhenRefineEnds_ThenItIsMatchedToTheNewWording", async () => {
    const t = await setup();
    const rewritten = ["WHEN used, the app shall log it", "WHEN used, the app shall work"];
    await t.gate.apply(t.run, { ...output(rewritten), postDeployCriteria: [rewritten[1]!] });
    expect((await t.ticket()).postDeployCriteria).toEqual([rewritten[1]]);
  });

  it("GivenRewrittenCriteriaThatAreNotAllEars_WhenRefineEnds_ThenTheOriginalsStayAndItIsNotReady", async () => {
    const t = await setup();
    await t.gate.apply(t.run, output(["Still vague"]));
    expect(await t.ticket()).toMatchObject({
      stage: "backlog",
      acceptanceCriteria: ["It logs", "WHEN used, the app shall work"],
    });
  });

  it("GivenACriterionRefineCannotKeepInEars_WhenItAsksOne_ThenTheTicketWaitsOnTheQuestion", async () => {
    const t = await setup();
    await t.gate.apply(
      t.run,
      output(["Still vague"], [gap("What must it log?", { cost: "scope" })]),
    );
    expect(
      await t.tracker.listQuestions({ ticketId: (await t.ticket()).id, status: "open" }),
    ).toHaveLength(1);
    expect((await t.ticket()).needsYouReason?.kind).not.toBe("not_ready");
    expect((await t.ticket()).acceptanceCriteria).toEqual([
      "It logs",
      "WHEN used, the app shall work",
    ]);
  });
});

describe("RefineGate.askHeld (AI-75)", () => {
  const at = "2026-11-11T09:00:00.000Z";
  const held = (n: number, over: Partial<Assumption> = {}): Assumption =>
    Assumption.parse({
      id: `run-1-a${n}`,
      text: `assume ${n}`,
      question: `Question ${n}?`,
      cost: "scope",
      confidence: "unsure",
      demotedBy: "daily_cap",
      runId: "run-1",
      createdAt: at,
      ...over,
    });

  async function setup(assumptions: Assumption[], dailyQuestionCap = 5) {
    // Ticks, so every write gets a new `updatedAt` and a stale claim conflicts.
    let ms = Date.parse(at);
    const clock = () => new Date(ms++);
    const tracker = new InMemoryWorkTracker(clock);
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    await tracker.updateProject(project.id, { dailyQuestionCap });
    const made = await tracker.createTicket(project.id, { title: "Board" }, "andy");
    await tracker.updateTicket(
      project.id,
      made.id,
      { fields: { upNextRank: "0000000001", refineAssumptions: assumptions } },
      "system",
    );
    const gate = new RefineGate(tracker, clock);
    const ticket = async () => (await tracker.getTicket(project.id, made.id))!;
    const open = () => tracker.listQuestions({ ticketId: made.id, status: "open" });
    return { tracker, project, gate, ticket, open };
  }

  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

  it("GivenThreeHeldGapsAndADailyCapOfTwo_WhenAsked_ThenOnlyTwoBecomeQuestions", async () => {
    const t = await setup([held(1), held(2), held(3)], 2);
    expect(await t.gate.askHeld(await t.ticket())).toBe(2);
    expect((await t.open()).map((q) => q.text)).toEqual(["Question 1?", "Question 2?"]);
    const after = await t.ticket();
    expect(after.refineAssumptions.map((a) => a.status)).toEqual([
      "promoted",
      "promoted",
      "assumed",
    ]);
    expect(after).toMatchObject({ needsAttention: true, dorStatus: "not_met" });
    // The asked ones count against the cap: asking again finds no room.
    expect(await t.gate.askHeld(after)).toBe(0);
  });

  it("GivenManyOldAnsweredQuestions_WhenTheCapIsChecked_ThenNoneOfThemIsRead", async () => {
    // AI-949: the cap read every question the project ever had (about 840) on each dispatch.
    let ms = Date.parse(at) - 3 * 24 * 60 * 60_000;
    const clock = () => new Date(ms++);
    const tracker = new InMemoryWorkTracker(clock);
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    await tracker.updateProject(project.id, { dailyQuestionCap: 2 });
    const old = await tracker.createTicket(project.id, { title: "Old" }, "andy");
    for (let i = 0; i < 20; i++) {
      const q = await tracker.askQuestion(project.id, old.id, { text: `Old ${i}?` }, "system");
      await tracker.answerQuestion(q.id, "yes", "ui", "andy");
    }
    ms = Date.parse(at);
    const made = await tracker.createTicket(project.id, { title: "Board" }, "andy");
    await tracker.updateTicket(
      project.id,
      made.id,
      { fields: { upNextRank: "0000000001", refineAssumptions: [held(1), held(2), held(3)] } },
      "system",
    );
    const listed = vi.spyOn(tracker, "listQuestions");
    expect(
      await new RefineGate(tracker, clock).askHeld((await tracker.getTicket(project.id, made.id))!),
    ).toBe(2);
    const read = await Promise.all(listed.mock.results.map((r) => r.value as Promise<unknown[]>));
    expect(read.flat()).toEqual([]);
  });

  it("GivenACheapOrUndemotedGap_WhenAsked_ThenNothingIsAsked", async () => {
    const t = await setup([held(1, { cost: "reversible" }), held(2, { demotedBy: null })]);
    expect(await t.gate.askHeld(await t.ticket())).toBe(0);
    expect(await t.open()).toEqual([]);
  });

  it("GivenAClaimWhoseAskWasLost_WhenAskedAgainWithTheCapSpent_ThenItIsAskedOnceWithTheClaimedId", async () => {
    const t = await setup([held(1)], 1);
    const before = await t.ticket();
    // A crash after the claim landed and before the ask: the gap is promoted, no question yet.
    await t.tracker.updateTicket(
      t.project.id,
      before.id,
      {
        fields: {
          refineAssumptions: [{ ...held(1), status: "promoted", questionId: "run-1-a1-h1-q1" }],
        },
      },
      "system",
    );
    expect(await t.gate.askHeld(await t.ticket())).toBe(1);
    expect(await t.gate.askHeld(await t.ticket())).toBe(0);
    const open = await t.open();
    expect(open.map((q) => q.id)).toEqual(["run-1-a1-h1-q1"]);
  });

  it("GivenTwoLostClaimsAndThreeHeldGaps_WhenAsked_ThenTheLostClaimsTakeTheirSlotsFirst", async () => {
    const lost = (n: number) => held(n, { status: "promoted", questionId: `run-1-a${n}-h1-q1` });
    const t = await setup([lost(1), lost(2), held(3), held(4), held(5)]);
    expect(await t.gate.askHeld(await t.ticket())).toBe(3);
    expect((await t.open()).map((q) => q.text)).toEqual([
      "Question 1?",
      "Question 2?",
      "Question 3?",
    ]);
    expect((await t.ticket()).refineAssumptions.map((a) => a.status)).toEqual([
      "promoted",
      "promoted",
      "promoted",
      "assumed",
      "assumed",
    ]);
  });

  it("GivenTwoOverlappingDispatchEvents_WhenBothAskTheSameHeldGap_ThenOneQuestionIsAsked", async () => {
    const t = await setup([held(1)]);
    const same = await t.ticket();
    await Promise.all([t.gate.askHeld(same), t.gate.askHeld(same)]);
    // A later event with the ticket as written: nothing more to ask.
    await t.gate.askHeld(await t.ticket());
    expect(await t.open()).toHaveLength(1);
    expect((await t.ticket()).refineAssumptions[0]).toMatchObject({
      status: "promoted",
      questionId: "run-1-a1-h1-q1",
    });
  });

  it("GivenAWithdrawnEarlierTry_WhenAskedAgain_ThenANewQuestionIsAsked", async () => {
    const t = await setup([held(1)]);
    await t.gate.askHeld(await t.ticket());
    const [first] = await t.open();
    await t.tracker.withdrawQuestion(first!.id, "system");
    const back = await t.ticket();
    await t.tracker.updateTicket(
      t.project.id,
      back.id,
      { fields: { refineAssumptions: [held(1)] } },
      "system",
    );
    expect(await t.gate.askHeld(await t.ticket())).toBe(1);
    const [second] = await t.open();
    expect(second!.id).not.toBe(first!.id);
    expect(second!.runId).toBe("run-1-a1-h2");
  });

  it("GivenAnIdea_WhenAsked_ThenNothingIsAsked", async () => {
    const t = await setup([held(1)]);
    const ticket = await t.ticket();
    expect(await t.gate.askHeld({ ...ticket, upNextRank: null })).toBe(0);
  });
});

describe("RefineGate split of an epic (AI-115)", () => {
  const at = "2026-11-12T09:00:00.000Z";
  const result = (children: RefineOutput["children"]): RefineOutput => ({
    summary: "s",
    type: "epic",
    size: "L",
    sizeReason: "many slices",
    risk: "low",
    riskReason: "r",
    confidence: "high",
    confidenceReason: "r",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
    outOfScope: [],
    touches: [],
    body: null,
    acceptanceCriteria: [],
    postDeployCriteria: null,
    epicOutcome: null,
    outcome: "split",
    reason: "Three slices",
    children,
    gaps: [],
  });
  const child = (title: string, blockedBy: number[] = [], touches: string[] = []) => ({
    title,
    body: `${title} body`,
    blockedBy,
    touches,
  });
  const slices = [
    child("Schema", [], ["packages/contracts/**"]),
    child("API", [0, 2], ["apps/api/**"]),
    child("UI"),
  ];

  async function setup(type: "epic" | "feature") {
    let ms = Date.parse(at);
    const clock = () => new Date(ms++);
    const tracker = new InMemoryWorkTracker(clock);
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    const grand = await tracker.createTicket(project.id, { title: "M4", type: "epic" }, "andy");
    const made = await tracker.createTicket(
      project.id,
      { title: "Boards", type, parentId: grand.id },
      "andy",
    );
    const enterUpNext = () =>
      tracker.updateTicket(
        project.id,
        made.id,
        { fields: { upNextRank: "0000000001", upNextAt: clock().toISOString() } },
        "system",
      );
    await enterUpNext();
    const run = { id: "run-1", projectId: project.id, ticketId: made.id, createdAt: at } as Run;
    const gate = new RefineGate(tracker, clock);
    const ticket = async () => (await tracker.getTicket(project.id, made.id))!;
    const children = async () =>
      (await tracker.listTickets(project.id)).filter((t) => t.title !== "M4" && t.id !== made.id);
    return { tracker, gate, run, ticket, children, grand, enterUpNext };
  }

  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

  it("GivenAnEpicSplit_WhenApplied_ThenChildrenAreInUpNextUnderTheEpicWithSiblingKeysAndTouches", async () => {
    const t = await setup("epic");
    const applied = await t.gate.apply(t.run, result(slices));
    const epic = await t.ticket();
    const [schema, api, ui] = await t.children();
    expect([schema?.title, api?.title, ui?.title]).toEqual(["Schema", "API", "UI"]);
    for (const kid of [schema, api, ui]) {
      expect(kid).toMatchObject({ parentId: epic.id, stage: "backlog", sentBackReason: null });
      expect(kid?.upNextRank).not.toBeNull();
    }
    expect(api?.blockedBy).toEqual([schema!.key, ui!.key]);
    expect(schema?.blockedBy).toEqual([]);
    expect(schema?.touches).toEqual(["packages/contracts/**"]);
    expect(epic).toMatchObject({ stage: "backlog", upNextRank: null, sentBackReason: null });
    expect(applied).toMatchObject({ notice: expect.stringContaining(api!.key) });
  });

  it("GivenAnEpicRefinedWithNothingToAsk_WhenApplied_ThenItStaysInBacklogAndNeedsNobody", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, {
      ...result([]),
      outcome: "ready",
      reason: null,
      body: "Boards Andy can trust.",
      acceptanceCriteria: ["Every board loads"],
      epicOutcome: "Boards load",
    });
    // ADR-0164: an epic's stage follows its tickets, so refine never moves it to Ready.
    expect(await t.ticket()).toMatchObject({
      stage: "backlog",
      dorStatus: "met",
      needsAttention: false,
    });
  });

  it("GivenAnEpicSplitWhoseLastWriteWasLost_WhenTheSameRunIsAppliedAgain_ThenNoChildIsCreatedTwice", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, result(slices));
    const first = await t.children();
    await t.enterUpNext(); // As if the crash came before the epic left Up next.
    await t.gate.apply(t.run, result(slices));
    const again = await t.children();
    expect(again.map((k) => k.id)).toEqual(first.map((k) => k.id));
    expect(again.map((k) => k.blockedBy)).toEqual(first.map((k) => k.blockedBy));
  });

  it("GivenAFinishedEpicSplit_WhenTheSameRunIsAppliedAgain_ThenNothingMoreIsCreated", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, result(slices));
    await t.gate.apply(t.run, result(slices));
    expect(await t.children()).toHaveLength(3);
  });

  it("GivenAnEpicWithStories_WhenANewRefineRunSplitsItAgain_ThenExistingStoriesAreKeptNotDuplicated", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, result(slices));
    const first = await t.children();
    const api = first.find((k) => k.title === "API")!;
    // Andy edits a story's blockers between the two runs; a second run must not undo it.
    await t.tracker.updateTicket(api.projectId, api.id, { fields: { blockedBy: [] } }, "andy");
    await t.enterUpNext();

    const second = { ...t.run, id: "run-2", createdAt: new Date().toISOString() } as Run;
    const applied = await t.gate.apply(second, result([...slices, child("Docs", [0])]));

    const kids = await t.children();
    expect(kids.map((k) => k.title).sort()).toEqual(["API", "Docs", "Schema", "UI"]);
    expect(kids.find((k) => k.id === api.id)!.blockedBy).toEqual([]);
    const schema = kids.find((k) => k.title === "Schema")!;
    expect(kids.find((k) => k.title === "Docs")!.blockedBy).toEqual([schema.key]);
    expect("notice" in applied && applied.notice).toContain("already existed");
  });

  it("GivenAnUpNextTicketBeforeAnother_WhenSplit_ThenChildrenTakeItsPlaceInOrderBeforeTheNext", async () => {
    const t = await setup("feature");
    const next = await t.tracker.createTicket(t.grand.projectId, { title: "Next" }, "andy");
    await t.tracker.updateTicket(
      next.projectId,
      next.id,
      { fields: { upNextRank: "0000000002", upNextAt: at } },
      "andy",
    );
    const applied = await t.gate.apply(t.run, result(slices));
    const lane = (await t.tracker.listTickets(t.grand.projectId))
      .filter((k) => k.upNextRank !== null)
      .sort((a, b) => compareRanks(a.upNextRank!, b.upNextRank!))
      .map((k) => k.title);
    expect(lane).toEqual(["Schema", "API", "UI", "Next"]);
    expect("notice" in applied && applied.notice).toContain("in Up next");
  });

  it("GivenATicketAnAgentCreated_WhenSplit_ThenChildrenStayInIdeas", async () => {
    const t = await setup("feature");
    const made = await t.tracker.createTicket(
      t.grand.projectId,
      { title: "Piece", parentId: t.grand.id },
      "agent:run-0",
    );
    await t.tracker.updateTicket(
      made.projectId,
      made.id,
      { fields: { upNextRank: "0000000001", upNextAt: at } },
      "system",
    );
    const run = { ...t.run, ticketId: made.id } as Run;
    const applied = await t.gate.apply(run, result(slices));
    const kids = (await t.tracker.listTickets(t.grand.projectId)).filter((k) =>
      ["Schema", "API", "UI"].includes(k.title),
    );
    expect(kids).toHaveLength(3);
    for (const kid of kids) expect(kid.upNextRank).toBeNull();
    expect("notice" in applied && applied.notice).toContain("in Ideas");
  });

  it("GivenAnEpicResplitKeepingAStoryAndyMovedToIdeas_WhenApplied_ThenThatStoryStaysInIdeas", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, result(slices));
    const ui = (await t.children()).find((k) => k.title === "UI")!;
    await t.tracker.updateTicket(
      ui.projectId,
      ui.id,
      { fields: { upNextRank: null, upNextAt: null } },
      "andy",
    );
    await t.enterUpNext();
    const second = { ...t.run, id: "run-2", createdAt: new Date().toISOString() } as Run;
    await t.gate.apply(second, result([...slices, child("Docs")]));
    const kids = await t.children();
    expect(kids.find((k) => k.id === ui.id)!.upNextRank).toBeNull();
    expect(kids.find((k) => k.title === "Docs")!.upNextRank).not.toBeNull();
  });

  it("GivenANonEpicSplit_WhenApplied_ThenChildrenGoUnderItsEpicAndIgnoreSiblingLinksAndTouches", async () => {
    const t = await setup("feature");
    await t.gate.apply(t.run, result(slices));
    const kids = await t.children();
    expect(kids).toHaveLength(3);
    for (const kid of kids) {
      expect(kid).toMatchObject({ parentId: t.grand.id, blockedBy: [], touches: [] });
    }
  });

  it("GivenANonEpicSplit_WhenApplied_ThenTheParentIsCancelledWithTheLinksAndNoSentBackLabel", async () => {
    const t = await setup("feature");
    const applied = await t.gate.apply(t.run, result(slices));
    const parent = await t.ticket();
    expect(parent).toMatchObject({ stage: "cancelled", sentBackReason: null, upNextRank: null });
    const keys = (await t.children()).map((k) => k.key).join(", ");
    const events = await t.tracker.listEvents(parent.projectId, parent.id);
    const stage = events.find((e) => e.kind === "stage_changed");
    expect(stage?.body).toBe(`Split into ${keys}: Three slices`);
    expect("notice" in applied && applied.notice).toContain(`${parent.key} cancelled`);
  });

  it("GivenASplitTicketInAChainOfBlockers_WhenSplit_ThenItsPiecesTakeItsPlaceInTheChain", async () => {
    const t = await setup("feature");
    const first = await t.ticket();
    const parent = await t.tracker.updateTicket(
      first.projectId,
      first.id,
      { fields: { blockedBy: ["AI-50"] } },
      "andy",
    );
    const other = await t.tracker.createTicket(
      parent.projectId,
      { title: "Later", blockedBy: ["AI-99", parent.key] },
      "andy",
    );
    await t.gate.apply(t.run, result(slices));
    const keys = (await t.children()).filter((k) => k.id !== other.id).map((k) => k.key);
    const after = (await t.tracker.getTicket(other.projectId, other.id))!;
    expect(after.blockedBy).toEqual(["AI-99", ...keys]);
    // The pieces wait on what the parent waited on.
    for (const kid of await t.children()) {
      if (kid.id !== other.id) expect(kid.blockedBy).toEqual(["AI-50"]);
    }
  });

  it("GivenAnEpicSplit_WhenApplied_ThenTheEpicStaysInIdeasWithoutASentBackLabel", async () => {
    const t = await setup("epic");
    await t.gate.apply(t.run, result(slices));
    expect(await t.ticket()).toMatchObject({ stage: "backlog", sentBackReason: null });
  });
});

describe("RefineGate protected-path routing (AI-832)", () => {
  const at = "2026-12-21T09:00:00.000Z";
  const output = (touches: string[]): RefineOutput => ({
    summary: "s",
    type: "bug",
    size: "S",
    sizeReason: "One file.",
    risk: "low",
    riskReason: "r",
    confidence: "high",
    confidenceReason: "r",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
    outOfScope: [],
    touches,
    body: null,
    acceptanceCriteria: ["WHEN used, the app shall work"],
    postDeployCriteria: null,
    epicOutcome: null,
    outcome: "ready",
    reason: "Nothing more to ask",
    children: [],
    gaps: [],
  });

  async function setup(ticketTouches: string[] = [], type: "bug" | "epic" = "bug") {
    let ms = Date.parse(at);
    const clock = () => new Date(ms++);
    const tracker = new InMemoryWorkTracker(clock);
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    await tracker.updateProject(project.id, { dailyQuestionCap: 5 });
    const made = await tracker.createTicket(project.id, { title: "Fix CI", type }, "andy");
    await tracker.updateTicket(
      project.id,
      made.id,
      {
        fields: {
          upNextRank: "0000000001",
          size: "S",
          sizeReason: "Mine.",
          body: "Edit the workflow.",
          acceptanceCriteria: ["WHEN used, the app shall work"],
          touches: ticketTouches,
        },
      },
      "system",
    );
    const run = { id: "run-1", projectId: project.id, ticketId: made.id, createdAt: at } as Run;
    const gate = new RefineGate(tracker, clock);
    const ticket = async () => (await tracker.getTicket(project.id, made.id))!;
    return { tracker, gate, run, ticket };
  }

  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

  it("GivenTouchesOnlyOnProtectedPaths_WhenRefineEnds_ThenTheWorkerIsMeAndTheTicketIsFlaggedWithWhy", async () => {
    const t = await setup();
    await t.gate.apply(t.run, output([".github/workflows/ci.yml", "infra/main.tf"]));
    const ticket = await t.ticket();
    expect(ticket.overrides.assignee).toBe("me");
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ kind: "system", cause: "todo" });
    expect(JSON.stringify(ticket.needsYouReason)).toContain("session");
  });

  it("GivenTouchesOnProtectedAndOrdinaryPaths_WhenRefineEnds_ThenTheWorkerIsNotChanged", async () => {
    const t = await setup();
    await t.gate.apply(t.run, output(["scripts/a.mjs", "packages/domain/src/a.ts"]));
    const ticket = await t.ticket();
    expect(ticket.overrides.assignee).toBeUndefined();
    expect(ticket.needsAttention).toBe(false);
  });

  it("GivenTouchesOnAKeptPath_WhenRefineEnds_ThenItSaysSoAndRoutesTheTicketToASessionWithTheKeptPaths", async () => {
    const t = await setup();
    const applied = await t.gate.apply(
      t.run,
      output(["platform/baseline/baseline.mjs", "packages/domain/src/a.ts"]),
    );
    const ticket = await t.ticket();
    expect(ticket.stage).toBe("ready");
    expect(ticket.overrides.assignee).toBe("me");
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ kind: "system", cause: "todo" });
    const note = JSON.stringify(ticket.needsYouReason);
    expect(note).toContain("platform/baseline/baseline.mjs");
    expect(note).not.toContain("packages/domain/src/a.ts");
    expect(note).toContain("session");
    expect(JSON.stringify(applied)).toContain("platform/baseline/baseline.mjs");
  });

  it("GivenAWorkerAndyAlreadyPicked_WhenTouchesAreProtected_ThenHisPickStays", async () => {
    const t = await setup([".github/workflows/ci.yml"]);
    const own = await t.ticket();
    await t.tracker.updateTicket(
      own.projectId,
      own.id,
      { fields: { overrides: { assignee: "agent" } } },
      "andy",
    );
    await t.gate.apply(t.run, output([".github/workflows/ci.yml"]));
    expect((await t.ticket()).overrides.assignee).toBe("agent");
  });

  it("GivenAnOpenQuestion_WhenTouchesAreProtected_ThenTheQuestionsFlagStays", async () => {
    const t = await setup();
    const own = await t.ticket();
    await t.tracker.askQuestions(own.projectId, own.id, [{ text: "Which job?" }], "agent:r0", "r0");
    await t.gate.apply(t.run, output([".github/workflows/ci.yml"]));
    const ticket = await t.ticket();
    expect(ticket.overrides.assignee).toBeUndefined();
    expect(ticket.needsYouReason).toMatchObject({ cause: "questions" });
  });

  it("GivenItsEpicPicksTheAgent_WhenTouchesAreProtected_ThenTheEpicsPickStays", async () => {
    const t = await setup();
    const own = await t.ticket();
    const epic = await t.tracker.createTicket(own.projectId, { title: "CI", type: "epic" }, "andy");
    await t.tracker.updateTicket(
      own.projectId,
      epic.id,
      { fields: { overrides: { assignee: "agent" } } },
      "andy",
    );
    await t.tracker.updateTicket(own.projectId, own.id, { fields: { parentId: epic.id } }, "andy");
    await t.gate.apply(t.run, output([".github/workflows/ci.yml"]));
    const ticket = await t.ticket();
    expect(ticket.overrides.assignee).toBeUndefined();
    expect(ticket.needsAttention).toBe(false);
  });

  it("GivenAnEpicWithProtectedTouches_WhenRefineEnds_ThenItsWorkerIsNotChanged", async () => {
    const t = await setup([], "epic");
    await t.gate.apply(t.run, output([".github/workflows/ci.yml"]));
    expect((await t.ticket()).overrides.assignee).toBeUndefined();
  });
});

describe("keptTouches (AI-1035)", () => {
  it("GivenTouches_WhenChecked_ThenOnlyTheKeptOnesComeBackOnce", () => {
    expect(
      keptTouches([
        "platform/procedures/adversarial-review.md",
        "README.md",
        "packages/domain/src/merge-verdict.ts",
        "README.md",
        "platform/procedures/adversarial-review.md",
      ]),
    ).toEqual([
      "platform/procedures/adversarial-review.md",
      "packages/domain/src/merge-verdict.ts",
    ]);
    expect(keptTouches(["platform/procedures/refine.md", "scripts/a.mjs"])).toEqual([]);
  });
});

describe("touchesOnlyProtected (AI-832)", () => {
  it("GivenNoTouches_WhenChecked_ThenItIsFalse", () => {
    expect(touchesOnlyProtected([])).toBe(false);
  });
  it("GivenProtectedAndOrdinaryPaths_WhenChecked_ThenItIsTrueOnlyWhenAllAreProtected", () => {
    expect(touchesOnlyProtected([".github/workflows/x.yml", "scripts/a.mjs"])).toBe(true);
    expect(touchesOnlyProtected([".github/workflows/x.yml", "README.md"])).toBe(false);
  });
});

describe("mechanical gaps refine fills itself (AI-1045)", () => {
  const ticket = (over: Partial<Ticket>) =>
    ({
      type: "feature",
      size: "M",
      sizeReason: null,
      acceptanceCriteria: ["WHEN used, the app shall log it", "The runner refuses it."],
      postDeployCriteria: null,
      risk: "low",
      confidence: "high",
      outOfScope: ["x"],
      touches: ["y"],
      body: "b",
      outcome: null,
      ...over,
    }) as unknown as Ticket;
  const output = (over: Partial<RefineOutput> = {}) =>
    ({
      size: "M",
      sizeReason: "Two modules and their tests.",
      acceptanceCriteria: [
        "WHEN used, the app shall log every call",
        "WHEN a preview-check step arrives, the runner shall refuse it.",
      ],
      postDeployCriteria: null,
      ...over,
    }) as RefineOutput;

  it("GivenOneNonEarsCriterionAndASameCountProposal_WhenFilled_ThenOnlyThatOneIsRewritten", () => {
    const proposal = output({
      acceptanceCriteria: [
        "Logs it",
        "WHEN a preview-check step arrives, the runner shall refuse it.",
      ],
    });
    expect(earsFills(ticket({}), proposal).acceptanceCriteria).toEqual([
      "WHEN used, the app shall log it",
      "WHEN a preview-check step arrives, the runner shall refuse it.",
    ]);
  });

  it("GivenAReorderedProposal_WhenFilled_ThenNoCriterionIsReplacedByAnothersRewrite", () => {
    const proposal = output({
      acceptanceCriteria: [
        "WHEN a preview-check step arrives, the runner shall refuse it.",
        "WHEN used, the app shall log every call",
      ],
    });
    // Same count, all EARS: the whole list is taken, both criteria kept.
    expect(earsFills(ticket({}), proposal).acceptanceCriteria).toEqual(proposal.acceptanceCriteria);
    const mixed = output({
      acceptanceCriteria: ["Refuses it.", "WHEN used, the app shall log every call"],
    });
    expect(earsFills(ticket({}), mixed)).toEqual({});
  });

  it("GivenARewriteInOtherTenses_WhenFilled_ThenItStillReplacesItsCriterion", () => {
    const board = ticket({
      acceptanceCriteria: ["WHEN the user opens the board, the app shall show it", "Cards drag"],
    });
    const proposal = output({
      acceptanceCriteria: ["Shows it", "WHEN a user drags a card, the app shall move the card"],
    });
    expect(earsFills(board, proposal).acceptanceCriteria).toEqual([
      "WHEN the user opens the board, the app shall show it",
      "WHEN a user drags a card, the app shall move the card",
    ]);
  });

  it("GivenAProposalSharingOnlyEarsWords_WhenFilled_ThenItReplacesNothing", () => {
    const board = ticket({ acceptanceCriteria: ["WHEN x, the app shall y", "The app exports"] });
    const proposal = output({ acceptanceCriteria: ["y", "WHEN asked, the app shall import"] });
    expect(earsFills(board, proposal)).toEqual({});
  });

  it("GivenNoEarsProposalForTheGap_WhenFilled_ThenNothingChanges", () => {
    const proposal = output({
      acceptanceCriteria: ["WHEN used, the app shall log it", "Refuses."],
    });
    expect(earsFills(ticket({}), proposal)).toEqual({});
  });

  it("GivenAllCriteriaInEars_WhenFilled_ThenNothingChanges", () => {
    const ready = ticket({ acceptanceCriteria: ["WHEN x, it shall y"] });
    expect(earsFills(ready, output())).toEqual({});
  });

  it("GivenABug_WhenFilled_ThenItsCriteriaStayInAnyWording", () => {
    expect(earsFills(ticket({ type: "bug" }), output())).toEqual({});
  });

  it("GivenASizeWithNoReasonAndTheSameSizeProposed_WhenFilled_ThenOnlyTheReasonIsFilled", () => {
    const fills = refineFills(ticket({ acceptanceCriteria: ["x"] }), output());
    expect(fills).toMatchObject({ sizeReason: "Two modules and their tests." });
    expect(fills).not.toHaveProperty("size");
  });

  it("GivenASizeWithNoReasonAndADifferentSizeProposed_WhenFilled_ThenNeitherChanges", () => {
    const fills = refineFills(ticket({ acceptanceCriteria: ["x"] }), output({ size: "L" }));
    expect(fills).not.toHaveProperty("size");
    expect(fills).not.toHaveProperty("sizeReason");
  });

  it("GivenASizeWithItsReason_WhenFilled_ThenTheReasonStays", () => {
    const fills = refineFills(ticket({ sizeReason: "Mine.", acceptanceCriteria: ["x"] }), output());
    expect(fills).not.toHaveProperty("sizeReason");
  });
});
