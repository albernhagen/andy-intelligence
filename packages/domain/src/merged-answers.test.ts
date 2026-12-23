import { InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Permissions from "./permissions";
import { TicketService } from "./tickets";

// The sibling access check is the per-question `can`; a test can refuse it for one question.
const refused = new Set<string>();
vi.mock("./permissions", async (actual) => {
  const real = await actual<typeof Permissions>();
  return {
    ...real,
    can: (...args: Parameters<typeof real.can>) => !refused.has(args[2] ?? "") && real.can(...args),
  };
});

describe("TicketService merged answers (AI-1055)", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    refused.clear();
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const siblings = async (n: number) => {
    const epic = await service.create(projectId, { title: "Boards", type: "epic" }, "andy");
    const tickets = [];
    for (let i = 0; i < n; i++)
      tickets.push(
        await service.create(projectId, { title: `Story ${i}`, parentId: epic.id }, "andy"),
      );
    const questions = [];
    for (const t of tickets)
      questions.push(
        await service.ask(
          projectId,
          t.id,
          { text: "Which board?", options: ["Kanban", "Scrum"] },
          "agent:r1",
        ),
      );
    return { tickets, questions };
  };

  it("GivenTheSameQuestionOnSiblingTickets_WhenTheMergedQuestionIsAnswered_ThenEachRecordsTheAnswer", async () => {
    const { questions, tickets } = await siblings(3);
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy", {
      siblings: questions.slice(1).map((q) => q.id),
    });
    const all = await tracker.listQuestions({ projectId });
    expect(all.map((q) => [q.status, q.answer, q.answeredVia])).toEqual([
      ["answered", "Kanban", "ui"],
      ["answered", "Kanban", "ui"],
      ["answered", "Kanban", "ui"],
    ]);
    for (const t of tickets)
      expect((await tracker.getTicket(projectId, t.id))?.needsAttention).toBe(false);
  });

  it("GivenNoSiblingsOption_WhenAnswered_ThenOnlyThatQuestionIsAnswered", async () => {
    const { questions } = await siblings(2);
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy");
    expect((await tracker.getQuestion(questions[1]!.id))?.status).toBe("open");
  });

  it("GivenOneSiblingAnsweredMeanwhile_WhenTheMergedQuestionIsAnswered_ThenItIsSkippedAndTheRestAnswered", async () => {
    const { questions } = await siblings(3);
    // Answered between the siblings' read and their write.
    const original = tracker.answerQuestion.bind(tracker);
    tracker.answerQuestion = async (id, answer, via, actor) => {
      if (id === questions[0]!.id) await original(questions[1]!.id, "Scrum", "mcp", "andy");
      return original(id, answer, via, actor);
    };
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy", {
      siblings: questions.slice(1).map((q) => q.id),
    });
    const answers = await Promise.all(questions.map((q) => tracker.getQuestion(q.id)));
    expect(answers.map((q) => q?.answer)).toEqual(["Kanban", "Scrum", "Kanban"]);
  });

  it("GivenASiblingAskedAfterTheInboxWasShown_WhenTheMergedQuestionIsAnswered_ThenItStaysOpen", async () => {
    const { questions } = await siblings(3);
    // The caller was shown only the second question as a sibling; the third came later.
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy", {
      siblings: [questions[1]!.id],
    });
    const after = await Promise.all(questions.map((q) => tracker.getQuestion(q.id)));
    expect(after.map((q) => q?.status)).toEqual(["answered", "answered", "open"]);
  });

  it("GivenARequestNamingAQuestionTheRuleDoesntMerge_WhenAnswered_ThenThatQuestionStaysOpen", async () => {
    const { questions, tickets } = await siblings(2);
    const other = await service.ask(
      projectId,
      tickets[1]!.id,
      { text: "Which colour?", options: ["Red", "Blue"] },
      "agent:r1",
    );
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy", {
      siblings: [questions[1]!.id, other.id],
    });
    expect((await tracker.getQuestion(questions[1]!.id))?.status).toBe("answered");
    expect((await tracker.getQuestion(other.id))?.status).toBe("open");
  });

  it("GivenTheCallerCantAnswerInTheSiblingsProject_WhenTheMergedQuestionIsAnswered_ThenNoSiblingIsWritten", async () => {
    const { questions } = await siblings(2);
    const write = vi.spyOn(tracker, "answerQuestion");
    // `requireCan` on the answer's own question keeps the real rule; only the sibling check refuses.
    refused.add(projectId);
    await service.answer(questions[0]!.id, "Kanban", "ui", "andy", {
      siblings: questions.slice(1).map((q) => q.id),
    });
    expect(write.mock.calls.map((c) => c[0])).toEqual([questions[0]!.id]);
    expect((await tracker.getQuestion(questions[1]!.id))?.status).toBe("open");
  });

  it("GivenMergedQuestions_WhenTheInboxIsRead_ThenEverySiblingIsReturnedForTheReadersToMerge", async () => {
    const { questions } = await siblings(2);
    const inbox = await service.needsYou();
    expect(inbox.questions.map((q) => q.id).sort()).toEqual(questions.map((q) => q.id).sort());
  });
});
