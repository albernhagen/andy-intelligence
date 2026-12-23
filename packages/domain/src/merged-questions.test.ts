import { describe, expect, it } from "vitest";
import type { Question, Ticket } from "@andy/contracts";
import { inboxCards, waitingCounts, withoutQuestion } from "./inbox-order";
import {
  MERGED_SIBLINGS_MAX,
  mergeSiblingQuestions,
  questionMatchKey,
  siblingsOf,
} from "./merged-questions";

const ticket = (id: string, over: Partial<Ticket> = {}) =>
  ({
    id,
    key: `AI-${id}`,
    projectId: "ai",
    parentId: "epic1",
    type: "feature",
    archived: false,
    stage: "in_progress",
    rank: id,
    ...over,
  }) as Ticket;

const question = (id: string, ticketId: string, over: Partial<Question> = {}) =>
  ({
    id,
    ticketId,
    projectId: "ai",
    text: "Which board?",
    options: ["Kanban", "Scrum"],
    status: "open",
    urgency: "normal",
    createdAt: `2026-12-0${id.slice(-1)}T00:00:00.000Z`,
    ...over,
  }) as Question;

const byId = (tickets: Ticket[]) => new Map(tickets.map((t) => [t.id, t]));

describe("merged questions (AI-1055)", () => {
  it("GivenTheSameLineAndOptionsWrittenDifferently_WhenKeyed_ThenTheKeysMatch", () => {
    expect(questionMatchKey({ text: "  Which   BOARD?", options: ["scrum ", "Kanban."] })).toBe(
      questionMatchKey({ text: "Which board", options: ["Kanban", "Scrum"] }),
    );
    expect(questionMatchKey({ text: "Which board?", options: ["Kanban"] })).not.toBe(
      questionMatchKey({ text: "Which board?", options: ["Kanban", "Scrum"] }),
    );
  });

  it("GivenSiblingTicketsAskingTheSameQuestion_WhenMerged_ThenTheOldestIsShownAndTheRestFolded", () => {
    const qs = [question("q2", "t2"), question("q1", "t1"), question("q3", "t3")];
    const merged = mergeSiblingQuestions(qs, byId([ticket("t1"), ticket("t2"), ticket("t3")]));
    expect(merged.alsoAsked.get("q1")?.map((q) => q.id)).toEqual(["q2", "q3"]);
    expect([...merged.folded]).toEqual(["q2", "q3"]);
    expect(siblingsOf("q2", merged, qs).map((q) => q.id)).toEqual(["q1", "q3"]);
  });

  it("GivenDifferentEpicsOrProjectsOrAnEpicOrADoneTicket_WhenMerged_ThenNothingMerges", () => {
    const tickets = byId([
      ticket("t1"),
      ticket("t2", { parentId: "epic2" }),
      ticket("t3", { parentId: null }),
      ticket("t4", { type: "epic" }),
      ticket("t5", { stage: "done" }),
      ticket("t6", { projectId: "ops" }),
    ]);
    const qs = [
      question("q1", "t1"),
      question("q2", "t2"),
      question("q3", "t3"),
      question("q4", "t4"),
      question("q5", "t5"),
      question("q6", "t6", { projectId: "ops" }),
      question("q7", "t1", { text: "Which order?" }),
    ];
    expect(mergeSiblingQuestions(qs, tickets).folded.size).toBe(0);
  });

  it("GivenTwoMatchesOnOneTicket_WhenMerged_ThenTheSecondStaysItsOwnQuestion", () => {
    const qs = [question("q1", "t1"), question("q2", "t1"), question("q3", "t2")];
    const merged = mergeSiblingQuestions(qs, byId([ticket("t1"), ticket("t2")]));
    expect(merged.alsoAsked.get("q1")?.map((q) => q.id)).toEqual(["q3"]);
    expect(merged.folded.has("q2")).toBe(false);
  });

  it("GivenMoreSiblingsThanTheCap_WhenMerged_ThenTheRestStayApart", () => {
    const n = MERGED_SIBLINGS_MAX + 2;
    const tickets = Array.from({ length: n + 1 }, (_, i) => ticket(`t${i}`));
    const qs = tickets.map((t, i) =>
      question(`q${i}`, t.id, { createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }),
    );
    const merged = mergeSiblingQuestions(qs, byId(tickets));
    expect(merged.alsoAsked.get("q0")).toHaveLength(MERGED_SIBLINGS_MAX);
    expect(merged.folded.size).toBe(MERGED_SIBLINGS_MAX);
  });

  it("GivenMergedQuestions_WhenTheInboxIsBuilt_ThenOneRowShowsThemAndTheCountsMatchTheRows", () => {
    // t1 and t2 ask the same thing; t3 asks it too but also has a question of its own.
    const data = {
      questions: [
        question("q1", "t1"),
        question("q2", "t2"),
        question("q3", "t3"),
        question("q4", "t3", { text: "Which order?" }),
      ],
      tickets: [ticket("t1"), ticket("t2"), ticket("t3")],
    };
    const { active } = inboxCards(data);
    expect(active.map((c) => c.ticketId).sort()).toEqual(["t1", "t3"]);
    const first = active.find((c) => c.ticketId === "t1");
    expect(first?.alsoAsked?.q1?.map((s) => s.ticket?.key)).toEqual(["AI-t2", "AI-t3"]);
    expect(active.find((c) => c.ticketId === "t3")?.questions.map((q) => q.id)).toEqual(["q4"]);
    const counts = waitingCounts(data);
    expect(counts.total).toBe(active.length);
    expect(counts.tickets).toBe(2);
    expect(counts.byProject.get("ai")).toBe(2);
  });

  it("GivenAMergedAnswer_WhenRemovedBeforeTheRefetch_ThenItsSiblingsAndTheirSettledTicketsLeave", () => {
    const data = {
      questions: [
        question("q1", "t1"),
        question("q2", "t2"),
        question("q3", "t3"),
        question("q4", "t3", { text: "Which order?" }),
      ],
      tickets: [ticket("t1"), ticket("t2"), ticket("t3")],
    };
    const after = withoutQuestion(data, "q1", true);
    expect(after.questions.map((q) => q.id)).toEqual(["q4"]);
    expect(after.tickets.map((t) => t.id)).toEqual(["t3"]);
    expect(withoutQuestion(data, "q1").questions.map((q) => q.id)).toEqual(["q2", "q3", "q4"]);
  });
});
