import { describe, expect, it } from "vitest";
import type { Question, Ticket } from "@andy/contracts";
import {
  countIn,
  groupCountIn,
  inboxCards,
  inboxItems,
  waitingCounts,
  withoutQuestion,
} from "./inbox-order";

const ticket = (id: string, projectId: string) => ({ id, projectId }) as Ticket;
const question = (id: string, ticketId: string, projectId: string) =>
  ({ id, ticketId, projectId, urgency: "normal", createdAt: "2026-01-01T00:00:00Z" }) as Question;

// AI-1 has two questions; AI-2 is flagged without one; OPS-1 has one question.
const data = {
  questions: [
    question("q1", "ai1", "ai"),
    question("q2", "ai1", "ai"),
    question("q3", "ops1", "ops"),
  ],
  tickets: [ticket("ai1", "ai"), ticket("ai2", "ai"), ticket("ops1", "ops")],
};

describe("needs you", () => {
  it("GivenFlaggedTicketsWithQuestions_WhenListed_ThenOnlyTicketsWithoutQuestionsAreFlaggedItems", () => {
    const { questions, flagged } = inboxItems(data);
    expect(questions.map((q) => q.id)).toEqual(["q1", "q2", "q3"]);
    expect(flagged.map((t) => t.id)).toEqual(["ai2"]);
  });

  it("GivenAProjectScope_WhenListed_ThenOnlyThatProjectsItems", () => {
    const { questions, flagged } = inboxItems(data, "ops");
    expect(questions.map((q) => q.id)).toEqual(["q3"]);
    expect(flagged).toEqual([]);
  });

  it("GivenATicketWithTwoQuestions_WhenCounted_ThenItCountsOnceLikeItsInboxCard", () => {
    const counts = waitingCounts(data);
    expect(counts.total).toBe(3);
    expect(counts.stale).toBe(0);
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 2, ops: 1 });
  });

  it("GivenADoneTicketWithAQuestion_WhenCounted_ThenItIsInTheTotalAndCountedStale", () => {
    const done = { ...ticket("ai3", "ai"), stage: "done" } as Ticket;
    const counts = waitingCounts({
      questions: [...data.questions, question("q4", "ai3", "ai")],
      tickets: [...data.tickets, done],
    });
    expect(counts.total).toBe(4);
    expect(counts.stale).toBe(1);
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 3, ops: 1 });
  });

  it("GivenWaitingDraftsAndPlans_WhenCounted_ThenEachCountsOnceInTheTotalAndItsProject", () => {
    const counts = waitingCounts(data, {
      decisions: [{ projectId: "medi" }, { projectId: "medi" }, { projectId: "ai" }],
    });
    expect(counts.total).toBe(6);
    expect(counts.tickets).toBe(3);
    expect(counts.decisions).toBe(3);
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 3, ops: 1, medi: 2 });
  });

  it("GivenAnEpicWithQuestionsAndAWaitingBreakdown_WhenCounted_ThenTheEpicCountsOnceAsTheBreakdown", () => {
    // AI-535: the epic's own card (here ai1, two questions) folds into its breakdown's row.
    const counts = waitingCounts(data, { decisions: [{ projectId: "ai", epicId: "ai1" }] });
    expect(counts).toMatchObject({ total: 3, tickets: 2, decisions: 1 });
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 2, ops: 1 });
  });

  it("GivenOnlyAWaitingDraft_WhenCounted_ThenTheTotalIsNotZero", () => {
    const counts = waitingCounts(
      { questions: [], tickets: [] },
      { decisions: [{ projectId: "medi" }] },
    );
    expect(counts).toMatchObject({ total: 1, tickets: 0, decisions: 1 });
  });

  it("GivenSecurityAlertRows_WhenCounted_ThenEachRowCountsOnceInTheTotalAndItsProject", () => {
    const counts = waitingCounts(
      { questions: [], tickets: [] },
      { alerts: [{ projectId: "medi" }] },
    );
    expect(counts).toMatchObject({ total: 1, tickets: 0, decisions: 0, alerts: 1 });
    expect(Object.fromEntries(counts.byProject)).toEqual({ medi: 1 });
  });

  // AI-539: the inbox showed "Needs you 1" beside an epic to break down and five config proposals.
  it("GivenEveryKindOfInboxRow_WhenCounted_ThenEachRowWithAnActionCountsOnce", () => {
    const counts = waitingCounts(
      { questions: [question("q1", "ai1", "ai")], tickets: [ticket("ai1", "ai")] },
      {
        decisions: [{ projectId: "ai" }],
        alerts: [{ projectId: "ops" }],
        merges: [{ projectId: "ai" }, { projectId: "ops" }],
        configProposals: [
          ...Array.from({ length: 4 }, () => ({ projectId: "ai" })),
          { projectId: null },
        ],
        epicsToBreakDown: [{ projectId: "medi" }],
      },
    );
    // AI-872: the two merges are To merge rows, outside the total.
    expect(counts).toMatchObject({
      total: 9,
      tickets: 1,
      decisions: 1,
      alerts: 1,
      merges: 2,
      configProposals: 5,
      epicsToBreakDown: 1,
    });
    // The global config change is in the total, in no project.
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 6, ops: 1, medi: 1 });
    expect(countIn(counts)).toBe(9);
    expect(countIn(counts, "ops")).toBe(1);
    expect(countIn(counts, "none")).toBe(0);
  });

  // AI-872: To merge rows are listed under their heading but never in the Needs-you number.
  it("GivenOnlyPrsToMerge_WhenCounted_ThenTheNeedsYouCountIsZeroAndTheHeadingCountsThem", () => {
    const counts = waitingCounts(
      { questions: [], tickets: [] },
      { merges: [{ projectId: "ai", ticketTitle: "Lanes" }, { projectId: "ai" }] },
    );
    expect(counts).toMatchObject({ total: 0, merges: 2 });
    // AI-1578: one being updated from main waits for nothing from Andy, even a fix for a red main.
    const updating = { projectId: "ai", ticketTitle: "Fix deploy: x", state: "updating" as const };
    expect(
      waitingCounts({ questions: [], tickets: [] }, { merges: [updating, { projectId: "ai" }] }),
    ).toMatchObject({ total: 0, merges: 1, byGroup: { merge: 1, critical: 0 } });
    expect(countIn(counts, "ai")).toBe(0);
    expect(groupCountIn(counts, "merge")).toBe(2);
    expect(groupCountIn(counts, "merge", "ai")).toBe(2);
  });
});

describe("section proposals (AI-778)", () => {
  it("GivenOneRowPerProject_WhenCounted_ThenEachCountsOnceUnderDecide", () => {
    const counts = waitingCounts(
      { questions: [], tickets: [] },
      { sectionProposals: [{ projectId: "ai" }, { projectId: "ops" }] },
    );
    expect(counts).toMatchObject({ total: 2, sectionProposals: 2 });
    expect(counts.byProjectGroup.get("ai")?.decide).toBe(1);
  });
});

const full = (id: string, fields: Partial<Ticket>) =>
  ({
    id,
    projectId: "ai",
    key: id.toUpperCase(),
    type: "chore",
    body: "Why",
    acceptanceCriteria: ["Done when it works"],
    size: "S",
    sizeReason: "small",
    stage: "backlog",
    rank: "0001",
    archived: false,
    upNextRank: null,
    upNextAt: null,
    queuedStep: null,
    queuedAt: null,
    sentBackReason: null,
    refineAssumptions: [],
    outcome: null,
    ...fields,
  }) as Ticket;
const ask = (
  id: string,
  ticketId: string,
  urgency: Question["urgency"],
  createdAt = "2026-11-05",
) => ({ id, ticketId, projectId: "ai", urgency, createdAt }) as Question;

describe("inbox cards", () => {
  it("GivenTicketsAcrossStages_WhenGrouped_ThenReadyAdjacentFirstThenLaterStagesThenOtherBacklogThenStale", () => {
    const tickets = [
      full("a", { size: null, rank: "0001" }), // backlog, more gaps than its questions
      full("b", { stage: "in_progress", rank: "0002" }),
      full("c", { rank: "0009" }), // backlog, only its questions block Ready
      full("d", { stage: "done" }),
      full("e", { archived: true, stage: "cancelled" }),
    ];
    const questions = tickets.map((t) => ask(`q${t.id}`, t.id, "normal"));
    const { active, stale } = inboxCards({ questions, tickets });
    expect(active.map((c) => c.ticketId)).toEqual(["c", "b", "a"]);
    expect(stale.map((c) => c.ticketId)).toEqual(["d", "e"]);
  });

  it("GivenEqualStageAndRank_WhenGrouped_ThenTheMostUrgentCardAndQuestionComeFirst", () => {
    const tickets = [full("a", {}), full("b", {})];
    const questions = [
      ask("q1", "a", "normal"),
      ask("q2", "b", "low"),
      ask("q3", "b", "high", "2026-11-06"),
    ];
    const { active } = inboxCards({ questions, tickets });
    expect(active.map((c) => c.ticketId)).toEqual(["b", "a"]);
    expect(active[0]?.questions.map((q) => q.id)).toEqual(["q3", "q2"]);
  });

  it("GivenAFlaggedTicketWithoutQuestions_WhenGrouped_ThenItIsACardWithNoQuestions", () => {
    const { active } = inboxCards({ questions: [], tickets: [full("a", {})] });
    expect(active).toMatchObject([{ ticketId: "a", questions: [] }]);
  });

  it("GivenTheLastQuestionOnATicket_WhenAnswered_ThenTheQuestionAndItsTicketLeave", () => {
    const after = withoutQuestion(data, "q3");
    expect(after.questions.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect(after.tickets.map((t) => t.id)).toEqual(["ai1", "ai2"]);
  });

  it("GivenAnotherQuestionStillOpen_WhenOneIsAnswered_ThenTheTicketStays", () => {
    const after = withoutQuestion(data, "q1");
    expect(after.questions.map((q) => q.id)).toEqual(["q2", "q3"]);
    expect(after.tickets).toHaveLength(3);
  });

  it("GivenTheReadCarriesWaitingMerges_WhenAQuestionIsAnswered_ThenTheyStay", () => {
    const merges = { merges: [], truncated: false };
    const after = withoutQuestion({ ...data, waitingMerges: merges }, "q3");
    expect(after.waitingMerges).toBe(merges);
  });
});
