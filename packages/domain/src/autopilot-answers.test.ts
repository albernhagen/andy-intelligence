import {
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type Assumption,
  type AutopilotAction,
  type GapCost,
  type Ticket,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_LIMITS, Autopilot, actionsInLastDay } from "./autopilot";
import {
  AutopilotAnswers,
  PR_LOOKUPS_PER_PASS,
  type PrStateReader,
  answerItems,
  answersChoice,
  answersContext,
  type AnswersContext,
} from "./autopilot-answers";
import { whyContext, whyYouReason } from "./autopilot-why";
import { systemReasonOf } from "./needs-you-reason";
import { TicketService } from "./tickets";
import { TOLERANCE_DEFAULT } from "./tolerance";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const OWNER = "user:u1";

function held(over: Partial<Assumption> = {}): Assumption {
  return {
    id: "run1-a1",
    text: "Compute it when read.",
    question: "Store it or compute it?",
    options: ["Compute it when read", "Store it"],
    cost: "direction",
    confidence: "unsure",
    demotedBy: "daily_cap",
    runId: "run1",
    status: "assumed",
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: NOW.toISOString(),
    context: "Why it matters.",
    choices: [
      { label: "Compute it when read", consequence: "No new store." },
      { label: "Store it", consequence: "A new store." },
    ],
    recommendation: { answer: "Compute it when read", reason: "No new store." },
    ...over,
  };
}

const flaggedTicket = (over: Partial<Ticket> = {}): Ticket =>
  ({
    id: "t1",
    key: "AI-1",
    title: "Thing",
    type: "feature",
    stage: "backlog",
    archived: false,
    needsAttention: true,
    needsYouReason: systemReasonOf("not_ready", "Held.", NOW),
    size: "S",
    risk: "low",
    confidence: "medium",
    upNextRank: "m",
    refineAssumptions: [held()],
    ...over,
  }) as Ticket;

const ctx = (over: Partial<AnswersContext> = {}): AnswersContext => ({
  enabled: true,
  undone: new Set(),
  lastDay: 0,
  answersLastDay: 0,
  ...over,
});

const question = (cost: GapCost | null, id = "run2-q1") => ({
  id,
  text: "Which approach?",
  suggestedAnswer: "A",
  cost,
  recommendation: { answer: "A", reason: "Simplest." },
});

describe("answerItems", () => {
  it("GivenOpenAndHeldQuestions_WhenListed_ThenQuestionsFirstWithTheirRecommendedAnswers", () => {
    const items = answerItems(flaggedTicket(), [question("reversible")]);
    expect(items).toEqual([
      {
        kind: "question",
        id: "run2-q1",
        question: "Which approach?",
        cost: "reversible",
        answer: "A",
      },
      {
        kind: "held",
        id: "run1-a1",
        question: "Store it or compute it?",
        cost: "direction",
        answer: "Compute it when read",
      },
    ]);
  });

  it("GivenAQuestionAskedFromAHeldOne_WhenItHasNoCost_ThenTheHeldOnesCostIsUsed", () => {
    const ticket = flaggedTicket({
      refineAssumptions: [held({ status: "promoted", questionId: "run1-a1-h1", cost: "scope" })],
    });
    expect(answerItems(ticket, [question(null, "run1-a1-h1")])[0]?.cost).toBe("scope");
  });
});

describe("answersChoice", () => {
  it("GivenAFlaggedTicket_WhenChosen_ThenItTakesEveryRecommendedAnswer", () => {
    const ticket = flaggedTicket();
    const choice = answersChoice(ticket, answerItems(ticket, [question("direction")]), ctx());
    expect(choice).toMatchObject({ act: true });
    expect(choice?.act && choice.items.map((i) => i.id)).toEqual(["run2-q1", "run1-a1"]);
  });

  it.each([
    [{ size: "L" as const }],
    [{ risk: "high" as const }],
    [{ confidence: "low" as const }],
    [{ size: null, risk: null, confidence: null }],
  ])("GivenTicket %o_WhenChosen_ThenItsScoresDontHoldTheAnswers (AI-1364)", (over) => {
    const ticket = flaggedTicket(over);
    const choice = answersChoice(ticket, answerItems(ticket, [question("scope")]), ctx());
    expect(choice).toMatchObject({ act: true });
    expect(choice?.act && choice.items.map((i) => i.id)).toEqual(["run2-q1", "run1-a1"]);
  });

  it("GivenAQuestionWhoseRecommendationIsATaskForAndy_WhenChosen_ThenItWaits (AI-1199)", () => {
    const ticket = flaggedTicket({ refineAssumptions: [] });
    const open = {
      id: "run2-q1",
      text: "What does the Dashboards card show for each chat step?",
      suggestedAnswer: "Paste the card's rows (step, chat turns, cut off) into the ticket.",
      cost: "direction" as const,
    };
    expect(answersChoice(ticket, answerItems(ticket, [open]), ctx())).toEqual({
      act: false,
      why: "facts_needed",
    });
  });

  it("GivenOnlyTrustOrSpendQuestions_WhenChosen_ThenTheyWaitAsCostly", () => {
    const ticket = flaggedTicket({ refineAssumptions: [held({ cost: "trust" })] });
    expect(answersChoice(ticket, answerItems(ticket, [question("spend")]), ctx())).toEqual({
      act: false,
      why: "costly_answer",
    });
  });

  it("GivenAQuestionWithNoCostRating_WhenChosen_ThenItWaits", () => {
    const ticket = flaggedTicket({ refineAssumptions: [] });
    expect(answersChoice(ticket, answerItems(ticket, [question(null)]), ctx())).toEqual({
      act: false,
      why: "no_cost_rating",
    });
  });

  it("GivenAnUnratedHandOffDecision_WhenItsRecommendationOnlyCloses_ThenItIsTaken (AI-1410)", () => {
    const ticket = flaggedTicket({ refineAssumptions: [] });
    const decision = (recommended: "Keep four lines" | "Add colours") => ({
      ...question(null),
      text: "Should the four unnamed models get their own line colours on the charts?",
      suggestedAnswer: null,
      recommendation: { answer: recommended, reason: "Eight lines are hard to read." },
      choices: [
        { label: "Add colours", consequence: "Builds it.", effect: "build" as const },
        { label: "Keep four lines", consequence: "Moves it to Done.", effect: "close" as const },
      ],
    });
    expect(
      answersChoice(ticket, answerItems(ticket, [decision("Keep four lines")]), ctx()),
    ).toMatchObject({
      act: true,
    });
    expect(answersChoice(ticket, answerItems(ticket, [decision("Add colours")]), ctx())).toEqual({
      act: false,
      why: "no_cost_rating",
    });
    // The recommendation names its option; case and spaces don't matter.
    const spaced = {
      ...decision("Keep four lines"),
      recommendation: { answer: " keep four lines", reason: "x" },
    };
    expect(answersChoice(ticket, answerItems(ticket, [spaced]), ctx())).toMatchObject({
      act: true,
    });
    const security = { ...decision("Keep four lines"), text: "Drop the security review step?" };
    expect(answersChoice(ticket, answerItems(ticket, [security]), ctx())).toEqual({
      act: false,
      why: "sensitive_answer",
    });
  });

  it("GivenASensitiveHeldQuestion_WhenChosen_ThenItWaitsSayingWhy", () => {
    const goal = held({ question: "Change the project's goal to cover billing?" });
    const ticket = flaggedTicket({ refineAssumptions: [goal] });
    expect(answersChoice(ticket, answerItems(ticket, []), ctx())).toEqual({
      act: false,
      why: "sensitive_answer",
    });
  });

  it("GivenOneSpendAndOneDirectionQuestion_WhenChosen_ThenOnlyTheDirectionOneIsTaken", () => {
    const ticket = flaggedTicket({ refineAssumptions: [held({ cost: "spend" })] });
    const choice = answersChoice(ticket, answerItems(ticket, [question("direction")]), ctx());
    expect(choice?.act && choice.items.map((i) => i.id)).toEqual(["run2-q1"]);
  });

  it("GivenOffUndoneOrAtTheCap_WhenChosen_ThenItSaysWhy", () => {
    const ticket = flaggedTicket();
    const items = answerItems(ticket, []);
    expect(answersChoice(ticket, items, ctx({ enabled: false }))).toEqual({
      act: false,
      why: "off",
    });
    expect(answersChoice(ticket, items, ctx({ undone: new Set(["t1"]) }))).toEqual({
      act: false,
      why: "undone",
    });
    expect(
      answersChoice(ticket, items, ctx({ answersLastDay: AUTOPILOT_LIMITS.answersPerDay })),
    ).toEqual({ act: false, why: "daily_cap" });
  });

  it("GivenTheSharedDailyCapIsUsed_WhenChosen_ThenAnswersStillAct", () => {
    const ticket = flaggedTicket();
    expect(
      answersChoice(ticket, answerItems(ticket, []), ctx({ lastDay: AUTOPILOT_LIMITS.perDay })),
    ).toMatchObject({ act: true });
  });

  it("GivenAnEpicAReadyTicketOrNothingToAnswer_WhenChosen_ThenTheRuleDoesntSpeak", () => {
    const epic = flaggedTicket({ type: "epic" });
    expect(answersChoice(epic, answerItems(epic, []), ctx())).toBeNull();
    const ready = flaggedTicket({ stage: "ready" });
    expect(answersChoice(ready, answerItems(ready, []), ctx())).toBeNull();
    const none = flaggedTicket({ refineAssumptions: [] });
    expect(answersChoice(none, answerItems(none, []), ctx())).toBeNull();
  });
});

describe("answersContext and the shared cap", () => {
  it("GivenAnswersInTheLog_WhenCounted_ThenTheyUseTheirOwnCapNotTheShared", () => {
    const entry = {
      id: "a1",
      projectId: "ai",
      kind: "accept_recommendation" as const,
      subject: { type: "ticket" as const, id: "t9", title: "AI-9: x" },
      reason: "Took it.",
      at: NOW.toISOString(),
      pullRequest: null,
      undoneAt: null,
      undoneBy: null,
    };
    const state = { actions: [entry] };
    expect(answersContext(state, NOW).answersLastDay).toBe(1);
    expect(actionsInLastDay(state, NOW)).toBe(0);
  });
});

describe("Why you", () => {
  const log = { actions: [] };

  it("GivenAHeldQuestion_WhenAsked_ThenAutopilotTakesItNextPass", () => {
    const item = { type: "ticket" as const, ticket: flaggedTicket(), openQuestions: 0 };
    expect(whyYouReason(item, whyContext(true, log, NOW, true, TOLERANCE_DEFAULT))).toBe(
      "next_pass",
    );
  });

  it("GivenAHighRiskTicket_WhenAsked_ThenAutopilotStillTakesItNextPass (AI-1364)", () => {
    const item = {
      type: "ticket" as const,
      ticket: flaggedTicket({ risk: "high" }),
      openQuestions: 1,
      questions: [question("direction")],
    };
    expect(whyYouReason(item, whyContext(true, log, NOW, true, TOLERANCE_DEFAULT))).toBe(
      "next_pass",
    );
  });

  it("GivenAQuestionNamingAPr_WhenAsked_ThenItNeverSaysNextPass (AI-1431)", () => {
    // "Why you" reads no PR states, so it can't promise what a closed PR would stop.
    const item = {
      type: "ticket" as const,
      ticket: flaggedTicket({ refineAssumptions: [] }),
      openQuestions: 1,
      questions: [
        {
          ...question("direction"),
          text: "Should this ticket wait until PR #628 merges, given the code is not on main yet?",
          recommendation: { answer: "Wait for PR #628 to merge", reason: "Order." },
        },
      ],
    };
    expect(whyYouReason(item, whyContext(true, log, NOW, true, TOLERANCE_DEFAULT))).toBe(
      "facts_needed",
    );
  });

  it("GivenNoToleranceOrNoQuestionList_WhenAsked_ThenTheOldLineStands", () => {
    const item = { type: "ticket" as const, ticket: flaggedTicket(), openQuestions: 1 };
    expect(whyYouReason(item, whyContext(true, log, NOW))).toBe("answer_needed");
    expect(whyYouReason(item, whyContext(true, log, NOW, true, TOLERANCE_DEFAULT))).toBe(
      "answer_needed",
    );
  });
});

describe("AutopilotAnswers", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemoryAutopilotLog;
  let tickets: TicketService;
  let answers: AutopilotAnswers;
  let autopilot: Autopilot;
  let ticket: Ticket;
  const runs = {
    activeForTicket: vi.fn(async () => [] as { id: string; step: string }[]),
    cancelForTicket: vi.fn(async () => []),
  };
  const now = () => NOW;

  async function setUp(fields: Partial<Ticket>, project: Record<string, unknown> = {}) {
    await tracker.updateProject("ai", project);
    await tracker.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          size: "S",
          sizeReason: "One function.",
          risk: "low",
          confidence: "medium",
          upNextRank: "m",
          needsAttention: true,
          needsYouReason: systemReasonOf("not_ready", "Held.", NOW),
          dorStatus: "not_met",
          ...fields,
        },
      },
      "system",
    );
  }

  const read = async () => (await tracker.getTicket("ai", ticket.id))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(now);
    await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    ticket = await tracker.createTicket(
      "ai",
      {
        type: "feature",
        title: "Thing",
        body: "Why.",
        acceptanceCriteria: ["WHEN it runs, the system shall work."],
      },
      OWNER,
    );
    store = new InMemoryAutopilotLog();
    tickets = new TicketService(tracker, null, null, now);
    answers = new AutopilotAnswers(
      tracker,
      store,
      tickets,
      runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
      { now },
    );
    autopilot = new Autopilot(
      tracker,
      store,
      {
        listPending: async () => [],
        decideMany: async () => ({ changes: [], pullRequest: null, failed: [] }),
      },
      {
        get: async () => null,
        reopen: async () => undefined as never,
        listPending: async () => [],
      },
      null,
      now,
    );
    autopilot.onTicketUndo((p, a, actor) => answers.putBack(p, a, actor));
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAHeldDirectionQuestion_WhenPassed_ThenItIsAcceptedAndTheTicketIsReady", async () => {
    await setUp({ refineAssumptions: [held()] });

    const [action] = await answers.pass("ai");

    expect(action).toMatchObject({
      kind: "accept_recommendation",
      subject: { type: "ticket", id: ticket.id },
      restore: { stage: "backlog", answers: { questionIds: [], assumptionIds: ["run1-a1"] } },
    });
    const after = await read();
    expect(after.refineAssumptions[0]?.status).toBe("accepted");
    expect(after.stage).toBe("ready");
    expect(after.needsAttention).toBe(false);
    const comments = (await tracker.listEvents("ai", ticket.id)).filter(
      (e) => e.kind === "comment",
    );
    expect(comments.at(-1)?.body).toContain("Autopilot: Took the recommended answer");
    expect(await answers.pass("ai")).toEqual([]);
  });

  it("GivenAnOpenDirectionQuestion_WhenPassed_ThenItIsAnsweredAndUndoOpensItAgain", async () => {
    await setUp({ refineAssumptions: [] });
    const q = await tracker.askQuestion(
      "ai",
      ticket.id,
      { ...question("direction"), text: "Which approach?" },
      "system",
    );

    const [action] = await answers.pass("ai");

    expect(action?.restore?.answers).toEqual({ questionIds: [q.id], assumptionIds: [] });
    expect(await tracker.getQuestion(q.id)).toMatchObject({
      status: "answered",
      answer: "A",
      answeredVia: "autopilot",
    });

    await autopilot.undo("ai", action!.id, OWNER);

    expect(await tracker.getQuestion(q.id)).toMatchObject({ status: "open", answer: null });
    const after = await read();
    expect(after.stage).toBe("backlog");
    expect(after.needsAttention).toBe(true);
    // Undone: Autopilot leaves it to Andy from now on.
    expect(await answers.pass("ai")).toEqual([]);
  });

  it("GivenAnAnswerWhoseFollowUpFails_WhenPassed_ThenItIsStillLoggedSoUndoReachesIt", async () => {
    await setUp({ refineAssumptions: [] });
    const q = await tracker.askQuestion("ai", ticket.id, question("direction"), "system");
    vi.spyOn(tracker, "updateTicket").mockRejectedValueOnce(new Error("transient"));

    const [action] = await answers.pass("ai");

    expect(await tracker.getQuestion(q.id)).toMatchObject({ answeredVia: "autopilot" });
    expect(action?.restore?.answers?.questionIds).toEqual([q.id]);
  });

  it("GivenAnAcceptedHeldQuestion_WhenUndone_ThenItIsHeldAgainInUpNext", async () => {
    await setUp({ refineAssumptions: [held()] });
    const [action] = await answers.pass("ai");

    await autopilot.undo("ai", action!.id, OWNER);

    const after = await read();
    expect(after.stage).toBe("backlog");
    expect(after.upNextRank).not.toBeNull();
    expect(after.refineAssumptions[0]?.status).toBe("assumed");
    expect(after.needsYouReason).toMatchObject({ cause: "not_ready" });
    expect(after.dorStatus).toBe("not_met");
  });

  it("GivenABuildStarted_WhenUndone_ThenUndoIsRefused", async () => {
    await setUp({ refineAssumptions: [held()] });
    const [action] = await answers.pass("ai");
    runs.activeForTicket.mockResolvedValueOnce([{ id: "r1", step: "build" }]);

    await expect(autopilot.undo("ai", action!.id, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });

  it("GivenAHighRiskLowConfidenceLargeTicketAtTheLowestTolerance_WhenPassed_ThenItIsAnswered (AI-1364)", async () => {
    await setUp(
      { refineAssumptions: [held({ cost: "scope" })], risk: "high", confidence: "low", size: "L" },
      { autoBuildMaxSize: "S" },
    );
    const [action] = await answers.pass("ai");
    expect(action?.reason).toContain("none about spend, access, merge rules or goals");
    expect((await read()).refineAssumptions[0]?.status).toBe("accepted");
  });

  it("GivenASpendHeldQuestion_WhenPassed_ThenItWaitsForAndy", async () => {
    await setUp({ refineAssumptions: [held({ cost: "spend" })] });
    expect(await answers.pass("ai")).toEqual([]);
    expect((await read()).refineAssumptions[0]?.status).toBe("assumed");
  });

  it("GivenAQuestionAboutAPrsState_WhenPassed_ThenItReadsThePrAndTakesTheAnswerOnlyWhenOpen (AI-1431)", async () => {
    const prHeld = held({
      cost: "facts",
      question:
        "Has PR #628 (MEDI-355: the water-factor job) merged or been dropped, since its waterfactor package and ADR-0181 aren't on main yet?",
      recommendation: { answer: "PR #628 will merge; build this after it", reason: "Likely." },
    });
    const withReader = (state: "open" | "closed" | null) => {
      const reader = vi.fn(async () => state);
      const a = new AutopilotAnswers(
        tracker,
        store,
        tickets,
        runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
        { now, prState: reader },
      );
      return { a, reader };
    };

    await setUp({ refineAssumptions: [prHeld] });
    expect(await answers.pass("ai")).toEqual([]);
    const closed = withReader("closed");
    expect(await closed.a.pass("ai")).toEqual([]);
    expect(closed.reader).toHaveBeenCalledWith("o/r", 628);
    expect(await withReader(null).a.pass("ai")).toEqual([]);
    expect((await read()).refineAssumptions[0]?.status).toBe("assumed");

    const open = withReader("open");
    const [action] = await open.a.pass("ai");
    expect(action?.kind).toBe("accept_recommendation");
    expect(open.reader).toHaveBeenCalledTimes(1);
    expect((await read()).refineAssumptions[0]?.status).toBe("accepted");
  });

  it("GivenAPrReadThatFailsOrIsPastTheCap_WhenPassed_ThenTheQuestionWaits (AI-1431)", async () => {
    const make = (reader: PrStateReader) =>
      new AutopilotAnswers(
        tracker,
        store,
        tickets,
        runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
        { now, prState: reader },
      );
    const wait = (question: string, answer: string) =>
      held({ cost: "facts", question, recommendation: { answer, reason: "Order." } });

    await setUp({
      refineAssumptions: [
        wait("Should this ticket wait until PR #628 merges?", "Wait for PR #628 to merge"),
      ],
    });
    const throwing = vi.fn(async () => {
      throw new Error("502");
    });
    expect(await make(throwing).pass("ai")).toEqual([]);
    expect(throwing).toHaveBeenCalledTimes(1);

    const many = Array.from({ length: PR_LOOKUPS_PER_PASS + 1 }, (_, i) => `PR #${i + 1}`);
    await setUp({
      refineAssumptions: [
        wait(`Should this ticket wait until ${many.join(" and ")} merge?`, "Wait for them"),
      ],
    });
    const open = vi.fn(async () => "open" as const);
    expect(await make(open).pass("ai")).toEqual([]);
    // More PRs than the cap can never all be read, so none is (AI-1454).
    expect(open).not.toHaveBeenCalled();
    expect((await read()).refineAssumptions[0]?.status).toBe("assumed");
  });

  /** A ticket flagged `minute` minutes in, whose one held question waits on PR #`pr`. */
  const flagWaitingOn = async (pr: number, minute: number) => {
    const t = await tracker.createTicket(
      "ai",
      { type: "feature", title: `PR ${pr}`, body: "Why.", acceptanceCriteria: [] },
      OWNER,
    );
    const at = new Date(NOW.getTime() + minute * 60_000);
    const assumption = held({
      cost: "facts",
      question: `Should this ticket wait until PR #${pr} merges?`,
      recommendation: { answer: `Wait for PR #${pr} to merge`, reason: "Order." },
    });
    await tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: systemReasonOf("not_ready", "Held.", at),
          refineAssumptions: [assumption],
        },
      },
      "system",
    );
    return t.id;
  };

  it("GivenMoreClosedPrsThanTheCap_WhenPassedAgain_ThenUnreadAndNewerOnesAreRead (AI-1454)", async () => {
    let minute = 0;
    const flag = (pr: number) => flagWaitingOn(pr, ++minute);
    const reads: number[] = [];
    const reader = vi.fn(async (_repo: string, n: number) => {
      reads.push(n);
      return n > 100 ? ("open" as const) : ("closed" as const);
    });
    const make = () =>
      new AutopilotAnswers(
        tracker,
        store,
        tickets,
        runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
        { now, prState: reader },
      );
    const passReads = async (on: AutopilotAnswers) => {
      reads.length = 0;
      const taken = await on.pass("ai");
      return { read: [...reads], taken: taken.map((t) => t.subject.id) };
    };
    const closed = Array.from({ length: PR_LOOKUPS_PER_PASS + 2 }, (_, i) => i + 1);
    for (const pr of closed) await flag(pr);

    const a = make();
    const first = await passReads(a);
    const second = await passReads(a);
    expect(first.read).toHaveLength(PR_LOOKUPS_PER_PASS);
    expect(second.read).toHaveLength(PR_LOOKUPS_PER_PASS);
    expect(new Set([...first.read, ...second.read])).toEqual(new Set(closed));
    expect([...first.taken, ...second.taken]).toEqual([]);

    const newer = await flag(101);
    const third = await passReads(a);
    expect(third.read).toContain(101);
    expect(third.read).toHaveLength(PR_LOOKUPS_PER_PASS);
    expect(third.taken).toEqual([newer]);

    // A restarted server has no memory of past reads: it starts with the newest questions.
    const newest = await flag(102);
    const restarted = await passReads(make());
    expect(restarted.read).toContain(102);
    expect(restarted.taken).toEqual([newest]);
  });

  it("GivenARestartBeforeEveryPass_WhenPassed_ThenAnOlderPrBehindNewerClosedOnesIsStillRead (AI-1454)", async () => {
    const reads: number[] = [];
    const reader = vi.fn(async (_repo: string, n: number) => {
      reads.push(n);
      return n > 100 ? ("open" as const) : ("closed" as const);
    });
    // Always draws the last of what's left, which is the oldest question.
    const restarted = () =>
      new AutopilotAnswers(
        tracker,
        store,
        tickets,
        runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
        { now, prState: reader, random: () => 0.999 },
      );
    const older = await flagWaitingOn(101, 1);
    for (let pr = 1; pr <= PR_LOOKUPS_PER_PASS; pr++) await flagWaitingOn(pr, pr + 1);

    const taken = await restarted().pass("ai");
    expect(reads).toHaveLength(PR_LOOKUPS_PER_PASS);
    // Half the reads stay with the newest questions.
    for (let pr = PR_LOOKUPS_PER_PASS; pr > PR_LOOKUPS_PER_PASS / 2; pr--) {
      expect(reads).toContain(pr);
    }
    expect(taken.map((t) => t.subject.id)).toEqual([older]);
  });

  it("GivenAQuestionHeldWhateverThePrsState_WhenPassed_ThenNoReadIsSpent (AI-1431)", async () => {
    await setUp({
      refineAssumptions: [
        held({
          cost: "spend",
          question: "Should this ticket wait until PR #628 merges?",
          recommendation: { answer: "Wait for PR #628 to merge", reason: "Order." },
        }),
      ],
    });
    const reader = vi.fn(async () => "open" as const);
    const a = new AutopilotAnswers(
      tracker,
      store,
      tickets,
      runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
      { now, prState: reader },
    );
    expect(await a.pass("ai")).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
  });

  it("GivenAProjectWithSeveralRepos_WhenPassed_ThenNoPrIsReadAndTheQuestionWaits (AI-1431)", async () => {
    await setUp({
      refineAssumptions: [
        held({
          cost: "facts",
          question: "Has PR #628 merged or been dropped?",
          recommendation: {
            answer: "PR #628 will merge; build this after it",
            reason: "Likely.",
          },
        }),
      ],
    });
    const project = (await tracker.getProject("ai"))!;
    vi.spyOn(tracker, "getProject").mockResolvedValue({ ...project, repos: ["o/r", "o/other"] });
    const reader = vi.fn(async () => "open" as const);
    const a = new AutopilotAnswers(
      tracker,
      store,
      tickets,
      runs as unknown as ConstructorParameters<typeof AutopilotAnswers>[3],
      { now, prState: reader },
    );
    expect(await a.pass("ai")).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
    expect((await read()).refineAssumptions[0]?.status).toBe("assumed");
  });

  it("GivenAutopilotOffOrPaused_WhenPassed_ThenNothingHappens", async () => {
    await setUp({ refineAssumptions: [held()] }, { autopilot: false });
    expect(await answers.pass("ai")).toEqual([]);
    await tracker.updateProject("ai", { autopilot: true, paused: true });
    expect(await answers.pass("ai")).toEqual([]);
  });

  it("GivenMoreTicketsThanAPass_WhenPassed_ThenAtMostAnswersPerPass", async () => {
    await setUp({ refineAssumptions: [held()] });
    for (let i = 0; i < AUTOPILOT_LIMITS.answersPerPass + 2; i++) {
      const t = await tracker.createTicket(
        "ai",
        {
          type: "feature",
          title: `T${i}`,
          body: "Why.",
          acceptanceCriteria: ["WHEN it runs, the system shall work."],
        },
        OWNER,
      );
      await tracker.updateTicket(
        "ai",
        t.id,
        {
          fields: {
            size: "S",
            sizeReason: "Small.",
            risk: "low",
            confidence: "high",
            upNextRank: `n${i}`,
            needsAttention: true,
            needsYouReason: systemReasonOf("not_ready", "Held.", NOW),
            refineAssumptions: [held({ id: `r${i}-a1`, runId: `r${i}` })],
          },
        },
        "system",
      );
    }
    const taken: AutopilotAction[] = await answers.pass("ai");
    expect(taken).toHaveLength(AUTOPILOT_LIMITS.answersPerPass);
  });
});
