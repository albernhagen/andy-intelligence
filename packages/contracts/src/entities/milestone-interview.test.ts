import { describe, expect, it } from "vitest";
import { BREAKDOWN_LIMITS } from "./epic-breakdown";
import { MILESTONE_SPEC_MAX, Milestone } from "./milestone";
import {
  MILESTONE_INTERVIEW_LIMITS,
  MilestoneInterview,
  MilestoneInterviewProposal,
  MilestoneInterviewStreamEvent,
  MilestoneInterviewTurnRequest,
  milestoneInterviewProposalJsonSchema,
  milestoneInterviewStoryCount,
  milestoneInterviewTicketCount,
  MilestoneInterviewAccept,
  MilestoneInterviewAcceptResult,
  MilestoneInterviewAnswerRequest,
  MilestoneInterviewDraft,
  MilestoneInterviewProposalInput,
  asInterviewQuestion,
  milestoneInterviewRedraftDue,
} from "./milestone-interview";

/** AI-434: the milestone interview's schemas. */

const story = {
  title: "Totals query",
  type: "feature",
  size: "S",
  sizeReason: "One query and its test.",
  body: "Sum distance and time per week.",
  acceptanceCriteria: ["WHEN a week ends the system shall store its totals"],
  touches: ["packages/domain"],
  blockedBy: [],
};
const epic = {
  title: "Get a weekly summary by email",
  outcome: "Andy gets Monday's totals without opening the app.",
  body: "Runners forget to look. Send the week's totals on Monday.",
  acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
  stories: [story, { ...story, title: "Email template", blockedBy: [0] }],
};
const proposal = {
  summary: "One epic so far.",
  spec: "# Weekly summary\n\n## Scope\n…",
  questions: ["Which day should the email go out?"],
  epics: [epic],
};

describe("milestone interview schemas", () => {
  it("GivenTheBreakdownTool_ThenItsSchemaIsAStrictObjectWithEveryPartRequired", () => {
    const schema = milestoneInterviewProposalJsonSchema();
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["overview", "summary", "spec", "epics", "questions"],
    });
    expect(JSON.stringify(schema)).toContain("stories");
    expect(JSON.stringify(schema).length).toBeLessThan(6_000);
  });

  it("GivenAProposal_ThenItParses_AndOneWithNoEpicsYetDoesToo", () => {
    expect(MilestoneInterviewProposal.safeParse(proposal).success).toBe(true);
    expect(MilestoneInterviewProposal.safeParse({ ...proposal, epics: [] }).success).toBe(true);
    expect(milestoneInterviewStoryCount(MilestoneInterviewProposal.parse(proposal))).toBe(2);
  });

  it("GivenAnOverview_ThenItIsKept_AndAnOlderDraftWithoutOneStillParses", () => {
    const overview = {
      what: "Runs log.",
      why: "Andy tracks load.",
      how: "Form first, then charts.",
    };
    expect(MilestoneInterviewProposal.parse({ ...proposal, overview }).overview).toEqual(overview);
    expect(MilestoneInterviewProposal.parse(proposal).overview).toBeUndefined();
    expect(
      MilestoneInterviewProposal.safeParse({ ...proposal, overview: { what: "x" } }).success,
    ).toBe(false);
  });

  it("GivenABadProposal_ThenItIsRefused", () => {
    const refused = (p: unknown) => MilestoneInterviewProposal.safeParse(p).success === false;
    // An epic with no stories, a story blocked by itself, an unknown field, too many of each.
    expect(refused({ ...proposal, epics: [{ ...epic, stories: [] }] })).toBe(true);
    expect(
      refused({ ...proposal, epics: [{ ...epic, stories: [{ ...story, blockedBy: [0] }] }] }),
    ).toBe(true);
    expect(refused({ ...proposal, create: true })).toBe(true);
    expect(
      refused({
        ...proposal,
        epics: Array.from({ length: MILESTONE_INTERVIEW_LIMITS.epics + 1 }, () => epic),
      }),
    ).toBe(true);
    expect(
      refused({
        ...proposal,
        questions: Array.from({ length: MILESTONE_INTERVIEW_LIMITS.questions + 1 }, () => "Why?"),
      }),
    ).toBe(true);
    expect(
      refused({ ...proposal, epics: [{ ...epic, stories: [{ ...story, type: "epic" }] }] }),
    ).toBe(true);
  });

  it("GivenAQuestion_ThenTheToolTakesOnlyTheDecisionFormat_AndStorageAlsoKeepsOldLines", () => {
    const decision = {
      question: "Which day?",
      required: true,
      context: "The email goes out weekly.",
      options: [
        { label: "Monday", consequence: "Start of the week." },
        { label: "Friday", consequence: "End of the week." },
      ],
      recommendation: { answer: "Monday", reason: "Plans the week." },
    };
    const input = (q: unknown) =>
      MilestoneInterviewProposalInput.safeParse({ ...proposal, questions: [q] }).success;
    expect(input(decision)).toBe(true);
    expect(input("Which day?")).toBe(false);
    expect(input({ ...decision, question: "Which day" })).toBe(false);
    expect(input({ ...decision, options: [decision.options[0]] })).toBe(false);
    expect(
      MilestoneInterviewProposalInput.safeParse({ ...proposal, questions: [decision, decision] })
        .success,
    ).toBe(false);
    const old = MilestoneInterviewProposal.parse(proposal);
    expect(asInterviewQuestion(old.questions[0]!)).toMatchObject({
      question: "Which day should the email go out?",
      required: false,
    });
  });

  it("GivenAnswers_ThenARedraftIsDueOnlyWhenTheLastRequiredOrTheLastOneIsAnswered", () => {
    const q = (question: string, required: boolean) => ({
      question,
      required,
      context: "c",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommendation: { answer: "A", reason: "r" },
    });
    const draft = (answered: string[]) => ({
      proposal: MilestoneInterviewProposal.parse({
        ...proposal,
        questions: [q("R1?", true), q("O1?", false), q("R2?", true)],
      }),
      answers: answered.map((question) => ({
        question,
        answer: "B",
        answeredAt: "2026-12-03T00:00:00.000Z",
        answeredVia: "ui" as const,
      })),
    });
    expect(milestoneInterviewRedraftDue(draft(["O1?"]), 1)).toBe(false);
    expect(milestoneInterviewRedraftDue(draft(["R1?"]), 0)).toBe(false);
    expect(milestoneInterviewRedraftDue(draft(["R1?", "R2?"]), 2)).toBe(true);
    expect(milestoneInterviewRedraftDue(draft(["R1?", "R2?"]), 1)).toBe(false); // O1 unanswered
    expect(milestoneInterviewRedraftDue(draft(["R1?", "R2?", "O1?"]), 1)).toBe(true);
    expect(
      MilestoneInterviewDraft.parse({ proposal, runId: "r", draftedAt: "2026-12-03T00:00:00.000Z" })
        .answers,
    ).toEqual([]);
    expect(MilestoneInterviewAnswerRequest.safeParse({ question: 10, answer: "x" }).success).toBe(
      false,
    );
  });

  it("GivenTheStoryCap_ThenItFitsOneBreakdown", () => {
    expect(MILESTONE_INTERVIEW_LIMITS.stories).toBeLessThanOrEqual(BREAKDOWN_LIMITS.tickets);
  });

  it("GivenAnAccept_ThenItHoldsAtMostEveryTicketOfOneProposal_AndTheStoredInterviewDefaultsToNone", () => {
    const accept = {
      by: "user:u1",
      startedAt: "2026-12-01T10:00:00.000Z",
      leaseUntil: null,
      ticketIds: [],
    };
    expect(MilestoneInterviewAccept.parse(accept).ticketIds).toEqual([]);
    const most = MILESTONE_INTERVIEW_LIMITS.epics * (MILESTONE_INTERVIEW_LIMITS.stories + 1);
    const ids = Array.from({ length: most + 1 }, (_, i) => `t${i}`);
    expect(MilestoneInterviewAccept.safeParse({ ...accept, ticketIds: ids }).success).toBe(false);
    expect(MilestoneInterviewAccept.safeParse({ ...accept, by: "nobody" }).success).toBe(false);
    expect(milestoneInterviewTicketCount(MilestoneInterviewProposal.parse(proposal))).toBe(3);
    expect(
      MilestoneInterviewAcceptResult.parse({
        epics: [{ id: "e", key: "OPS-1", title: "Epic", stories: [] }],
      }).epics,
    ).toHaveLength(1);
  });

  it("GivenTheMilestoneSpecCap_ThenItEqualsTheInterviews_AndAMilestoneMayHoldASpec", () => {
    expect(MILESTONE_SPEC_MAX).toBe(MILESTONE_INTERVIEW_LIMITS.spec);
    const at = "2026-12-01T10:00:00.000Z";
    const m = { id: "m1", projectId: "ops", name: "M1", outcome: "Done.", order: 0 };
    expect(Milestone.parse({ ...m, createdAt: at, updatedAt: at }).spec).toBeUndefined();
    expect(Milestone.parse({ ...m, spec: " # Spec ", createdAt: at, updatedAt: at }).spec).toBe(
      "# Spec",
    );
  });

  it("GivenAMessage_ThenItIsTrimmed_AndAnEmptyOrLongOneIsRefused", () => {
    expect(MilestoneInterviewTurnRequest.parse({ message: "  Monday " }).message).toBe("Monday");
    expect(MilestoneInterviewTurnRequest.safeParse({ message: " " }).success).toBe(false);
    expect(MilestoneInterviewTurnRequest.safeParse({ message: "x".repeat(4_001) }).success).toBe(
      false,
    );
  });

  it("GivenAStoredInterview_ThenTheMilestoneIdIsChecked_AndTheDraftDefaultsToNone", () => {
    const chat = {
      messages: [],
      spentMicroUsd: 0,
      startedAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    };
    expect(MilestoneInterview.parse({ milestoneId: "m1", chat }).draft).toBeNull();
    expect(MilestoneInterview.parse({ milestoneId: "m1", chat }).accept).toBeNull();
    expect(MilestoneInterview.safeParse({ milestoneId: "a/b", chat }).success).toBe(false);
  });

  it("GivenStreamEvents_ThenTextResultAndErrorParse", () => {
    expect(MilestoneInterviewStreamEvent.safeParse({ type: "text", text: "Hi" }).success).toBe(
      true,
    );
    expect(
      MilestoneInterviewStreamEvent.safeParse({
        type: "result",
        result: { kind: "off", reason: "no key" },
      }).success,
    ).toBe(true);
    expect(
      MilestoneInterviewStreamEvent.safeParse({ type: "fetch", url: "x", ok: true }).success,
    ).toBe(false);
  });
});
