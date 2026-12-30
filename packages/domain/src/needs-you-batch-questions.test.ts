import {
  DO_ALL_MAX,
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type Question,
  type Ticket,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Autopilot } from "./autopilot";
import { AutopilotAnswers } from "./autopilot-answers";
import { NeedsYouBatch } from "./needs-you-batch";
import {
  ApplyRecommended,
  questionPin,
  recommendedOn,
  recommendedOption,
} from "./needs-you-batch-questions";
import { systemReasonOf } from "./needs-you-reason";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const OWNER = "user:u1";

describe("recommendedOption", () => {
  const q = (over: Partial<Question> = {}) =>
    ({
      options: ["A", "B"],
      suggestedAnswer: null,
      recommendation: { answer: "A", reason: "Simplest." },
      ...over,
    }) as Question;

  it("GivenARecommendationThatIsAnOption_WhenRead_ThenItIsTheAnswer", () => {
    expect(recommendedOption(q())).toBe("A");
  });

  it("GivenNoRecommendation_WhenRead_ThenNone", () => {
    expect(recommendedOption(q({ recommendation: null }))).toBeNull();
  });

  it("GivenARecommendationThatMatchesNoOption_WhenRead_ThenNone", () => {
    expect(recommendedOption(q({ recommendation: { answer: "C", reason: "x" } }))).toBeNull();
    expect(recommendedOption(q({ options: [] }))).toBeNull();
  });

  it("GivenATicketThatStartedBuildingOrAnEpic_WhenCounted_ThenNoneIsAnswerable", () => {
    const open = [q(), q({ recommendation: null })];
    expect(recommendedOn({ stage: "backlog", type: "feature" }, open)).toEqual({
      recommended: 1,
      allRecommended: false,
    });
    expect(recommendedOn({ stage: "backlog" }, [q()])).toEqual({
      recommended: 1,
      allRecommended: true,
    });
    expect(recommendedOn({ stage: "in_progress" }, open).recommended).toBe(0);
    expect(recommendedOn({ stage: "backlog", type: "epic" }, open).recommended).toBe(0);
  });
});

describe("Take recommended on questions", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemoryAutopilotLog;
  let tickets: TicketService;
  let batch: NeedsYouBatch;
  let autopilot: Autopilot;
  let ticket: Ticket;
  const runs = {
    activeForTicket: vi.fn(async () => [] as { id: string; step: string }[]),
    cancelForTicket: vi.fn(async () => []),
  };
  const now = () => NOW;

  async function flagged(title: string): Promise<Ticket> {
    const t = await tracker.createTicket(
      "ai",
      { type: "feature", title, body: "Why.", acceptanceCriteria: ["WHEN x, the system shall y."] },
      OWNER,
    );
    await tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          upNextRank: "m",
          needsAttention: true,
          needsYouReason: systemReasonOf("questions", "Answer it.", NOW),
        },
      },
      "system",
    );
    return (await tracker.getTicket("ai", t.id))!;
  }

  const ask = (on: Ticket, text: string, recommended: string | null = "A") =>
    tracker.askQuestion(
      "ai",
      on.id,
      {
        text,
        options: ["A", "B"],
        suggestedAnswer: null,
        recommendation: recommended ? { answer: recommended, reason: "Simplest." } : null,
      },
      "system",
    );

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(now);
    await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    ticket = await flagged("Thing");
    store = new InMemoryAutopilotLog();
    tickets = new TicketService(tracker, null, null, now);
    batch = new NeedsYouBatch(
      tracker,
      store,
      null,
      {
        routine: null,
        tasks: null,
        autopilot: null,
        questions: new ApplyRecommended(tracker, store, tickets, now),
      },
      now,
    );
    const answers = new AutopilotAnswers(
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

  /** Previews, then applies the given ids with the pins the preview showed. */
  async function apply(ids: string[]) {
    const { rows } = await batch.preview(OWNER, "questions", "ai");
    const pins = Object.fromEntries(rows.map((r) => [r.subject.id, r.pin!]));
    return batch.run(OWNER, "questions", "ai", ids, { via: "web", pins });
  }

  it("GivenQuestionsWithAndWithoutARecommendation_WhenPreviewed_ThenOnlyRecommendedOnesAreListedAndNoneAnswered", async () => {
    const a = await ask(ticket, "Which approach?");
    await ask(ticket, "Which colour?", null);
    await ask(ticket, "Which size?", "C");

    const preview = await batch.preview(OWNER, "questions", "ai");

    expect(preview).toMatchObject({ cluster: "questions", label: "Take recommended", more: 0 });
    expect(preview.rows).toEqual([
      {
        projectId: "ai",
        subject: { type: "question", id: a.id, title: `${ticket.key}: Which approach?` },
        act: true,
        why: null,
        text: 'Answer: "A".',
        pin: questionPin(a, "A"),
      },
    ]);
    expect((await tracker.getQuestion(a.id))?.status).toBe("open");
  });

  it("GivenMoreQuestionsThanTheCap_WhenPreviewed_ThenAtMostTheCapAreListedAndTheRestCounted", async () => {
    for (let i = 0; i < DO_ALL_MAX + 3; i++) await ask(ticket, `Question ${i}?`);
    const preview = await batch.preview(OWNER, "questions", "ai");
    expect(preview.rows).toHaveLength(DO_ALL_MAX);
    expect(preview.more).toBe(3);
  });

  it("GivenThePreviewsRows_WhenApplied_ThenEachIsAnsweredAndLoggedAsAskedByAndyWithUndo", async () => {
    const a = await ask(ticket, "Which approach?");
    const b = await ask(ticket, "Which order?", "B");
    const { rows } = await batch.preview(OWNER, "questions", "ai");

    const run = await batch.run(
      OWNER,
      "questions",
      "ai",
      rows.map((r) => r.subject.id),
      { via: "web", pins: Object.fromEntries(rows.map((r) => [r.subject.id, r.pin!])) },
    );

    expect(run.results.map((r) => r.outcome)).toEqual(["done", "done"]);
    expect(await tracker.getQuestion(a.id)).toMatchObject({
      status: "answered",
      answer: "A",
      answeredVia: "ui",
    });
    expect((await tracker.getQuestion(b.id))?.answer).toBe("B");
    const logged = (await store.get("ai"))!.actions;
    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatchObject({
      id: run.results[0]!.actionId,
      kind: "answer_recommended",
      askedBy: OWNER,
      subject: { type: "ticket", id: ticket.id },
      restore: { answers: { questionIds: [a.id], assumptionIds: [] } },
    });
  });

  it("GivenAQuestionAnsweredOrChangedAfterThePreview_WhenApplied_ThenItIsSkippedAndSaysSo", async () => {
    const a = await ask(ticket, "Which approach?");
    const b = await ask(ticket, "Which order?");
    const c = await ask(ticket, "Which name?");
    const { rows } = await batch.preview(OWNER, "questions", "ai");
    await tickets.answer(a.id, "B", "ui", OWNER);
    const pins = Object.fromEntries(rows.map((r) => [r.subject.id, r.pin!]));
    pins[b.id] = "q00000000";

    const run = await batch.run(OWNER, "questions", "ai", [a.id, b.id, c.id], {
      via: "web",
      pins,
    });

    expect(run.results.map((r) => r.outcome)).toEqual(["skipped", "skipped", "done"]);
    expect(run.results[0]!.text).toContain("answered or changed since the list was shown");
    expect(run.results[1]!.text).toContain("changed since the list was shown");
    expect((await tracker.getQuestion(a.id))?.answer).toBe("B");
    expect((await tracker.getQuestion(b.id))?.status).toBe("open");
  });

  it("GivenNoPinsAndARecommendationChangedAfterThePreview_WhenApplied_ThenNothingIsAnsweredAndItSaysSo", async () => {
    const a = await ask(ticket, "Which approach?");
    const b = await ask(ticket, "Which order?");
    await batch.preview(OWNER, "questions", "ai");
    // After the preview, a's recommendation changes from "A" to "B".
    const list = tracker.listQuestions.bind(tracker);
    vi.spyOn(tracker, "listQuestions").mockImplementation(async (filter) =>
      (await list(filter)).map((q) =>
        q.id === a.id ? { ...q, recommendation: { answer: "B", reason: "Changed." } } : q,
      ),
    );

    const run = await batch.run(OWNER, "questions", "ai", [a.id, b.id], { via: "mcp" });

    expect(run.results.map((r) => r.outcome)).toEqual(["skipped", "skipped"]);
    expect(run.results[0]!.text).toContain("No pin from the preview");
    expect((await tracker.getQuestion(a.id))?.status).toBe("open");
    expect((await tracker.getQuestion(b.id))?.status).toBe("open");
  });

  it("GivenOneAnswerFails_WhenApplied_ThenTheOthersStillAnswer", async () => {
    const a = await ask(ticket, "Which approach?");
    const b = await ask(ticket, "Which order?");
    vi.spyOn(tickets, "answer").mockRejectedValueOnce(new Error("boom"));

    const run = await apply([a.id, b.id]);

    expect(run.results.map((r) => r.outcome)).toEqual(["failed", "done"]);
    expect(run.results[0]!.text).toContain("boom");
  });

  it("GivenNotTheOwner_WhenPreviewedOrApplied_ThenForbiddenAndNothingIsAnswered", async () => {
    const a = await ask(ticket, "Which approach?");
    await expect(batch.preview("agent:r1", "questions", "ai")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(batch.run("agent:r1", "questions", "ai", [a.id])).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await tracker.getQuestion(a.id))?.status).toBe("open");
  });

  it("GivenAnAnswerBeforeTheTicketStartedBuilding_WhenUndone_ThenTheQuestionReopensAndTheTicketIsFlagged", async () => {
    const a = await ask(ticket, "Which approach?");
    const run = await apply([a.id]);

    await autopilot.undo("ai", run.results[0]!.actionId!, OWNER);

    expect(await tracker.getQuestion(a.id)).toMatchObject({ status: "open", answer: null });
    const after = (await tracker.getTicket("ai", ticket.id))!;
    expect(after.needsAttention).toBe(true);
    expect(after.needsYouReason).toMatchObject({ cause: "questions" });
    expect(after.stage).toBe("backlog");
  });

  it("GivenTheTicketStartedBuilding_WhenUndone_ThenUndoIsRefusedAndSaysWhy", async () => {
    const a = await ask(ticket, "Which approach?");
    const run = await apply([a.id]);
    runs.activeForTicket.mockResolvedValueOnce([{ id: "r1", step: "build" }]);

    await expect(autopilot.undo("ai", run.results[0]!.actionId!, OWNER)).rejects.toMatchObject({
      code: "not_acceptable",
      message: expect.stringContaining("build has started"),
    });
    expect((await tracker.getQuestion(a.id))?.status).toBe("answered");
  });

  it("GivenApplyRecommendedIsOff_WhenPreviewed_ThenRefused", async () => {
    const off = new NeedsYouBatch(tracker, store, null, {
      routine: null,
      tasks: null,
      autopilot: null,
    });
    await expect(off.preview(OWNER, "questions", "ai")).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });
});
