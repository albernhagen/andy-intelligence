import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BREAKDOWN_LIMITS,
  EpicBreakdownDecision,
  EpicBreakdownProposal,
  EpicDraftResult,
  epicBreakdownProposalJsonSchema,
  type DraftedTicket,
} from "./epic-breakdown";
import { EPIC_OUTCOME_MAX } from "./index";

// The schema the plan-epic agent gets; EpicBreakdownProposal is the control plane's check.
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/plan-epic.schema.json", import.meta.url),
    "utf8",
  ),
);
const item = schema.properties.tickets.items;

const ticket = (over: Partial<DraftedTicket> = {}): DraftedTicket => ({
  title: "Log a run",
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: "A form that saves a run.",
  acceptanceCriteria: ["When Andy saves a run, the system shall list it."],
  touches: ["apps/web/**"],
  blockedBy: [],
  ...over,
});
const valid = { summary: "Two tickets.", tickets: [ticket(), ticket({ blockedBy: [0] })] };
const question = {
  question: "Should runs sync to Strava?",
  required: true,
  context: "The epic logs runs. Syncing changes two tickets.",
  options: [
    { label: "Sync", consequence: "Adds an OAuth ticket." },
    { label: "Don't sync", consequence: "Runs stay local." },
  ],
  recommendation: { answer: "Don't sync", reason: "Smaller first slice." },
};

describe("EpicBreakdownProposal", () => {
  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheCapsAndFieldsMatch", () => {
    expect(schema.properties.summary.maxLength).toBe(BREAKDOWN_LIMITS.summary);
    expect(schema.properties.tickets.maxItems).toBe(BREAKDOWN_LIMITS.tickets);
    expect(item.properties.title.maxLength).toBe(BREAKDOWN_LIMITS.title);
    expect(item.properties.body.maxLength).toBe(BREAKDOWN_LIMITS.body);
    expect(item.properties.sizeReason.maxLength).toBe(BREAKDOWN_LIMITS.sizeReason);
    expect(item.properties.acceptanceCriteria.maxItems).toBe(BREAKDOWN_LIMITS.criteria);
    expect(item.properties.acceptanceCriteria.items.maxLength).toBe(BREAKDOWN_LIMITS.criterion);
    expect(item.properties.touches.maxItems).toBe(BREAKDOWN_LIMITS.touches);
    expect(item.properties.touches.items.maxLength).toBe(BREAKDOWN_LIMITS.touch);
    expect(item.properties.blockedBy.items.maximum).toBe(BREAKDOWN_LIMITS.tickets - 1);
    expect(item.properties.type.enum).toEqual(["feature", "chore", "bug", "spike"]);
    expect(item.required.sort()).toEqual(Object.keys(ticket()).sort());
  });

  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheQuestionCapsMatch", () => {
    const q = schema.properties.questions;
    expect(schema.required).toContain("questions");
    expect(q.maxItems).toBe(BREAKDOWN_LIMITS.questions);
    expect(q.items.properties.question.maxLength).toBe(BREAKDOWN_LIMITS.question);
    expect(q.items.properties.options.maxItems).toBe(BREAKDOWN_LIMITS.options);
    expect(q.items.required.sort()).toEqual(Object.keys(question).sort());
  });

  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheOverviewMatches", () => {
    const o = schema.properties.overview;
    expect(schema.required).toContain("overview");
    expect(o.required.sort()).toEqual(["how", "what", "why"]);
    for (const k of ["what", "why", "how"])
      expect(o.properties[k].maxLength).toBe(BREAKDOWN_LIMITS.overviewLine);
  });

  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheSplitMatches_AI638", () => {
    const sp = schema.properties.split;
    expect(schema.required).toContain("split");
    expect(sp.maxItems).toBe(BREAKDOWN_LIMITS.split);
    expect(sp.items.required.sort()).toEqual(["outcome", "title"]);
    expect(sp.items.properties.title.maxLength).toBe(BREAKDOWN_LIMITS.title);
    expect(sp.items.properties.outcome.maxLength).toBe(BREAKDOWN_LIMITS.outcome);
    expect(BREAKDOWN_LIMITS.outcome).toBe(EPIC_OUTCOME_MAX);
  });

  it("GivenSplitEpics_WhenParsed_ThenKept_AndOverTheCapOrMissingAnOutcomeRefused_AI638", () => {
    const epic = { title: "Share runs with friends", outcome: "A friend sees Andy's runs." };
    expect(EpicBreakdownProposal.parse({ ...valid, split: [epic] }).split).toEqual([epic]);
    expect(EpicBreakdownProposal.parse(valid).split).toBeUndefined();
    const many = Array.from({ length: BREAKDOWN_LIMITS.split + 1 }, () => epic);
    expect(EpicBreakdownProposal.safeParse({ ...valid, split: many }).success).toBe(false);
    expect(
      EpicBreakdownProposal.safeParse({ ...valid, split: [{ title: epic.title }] }).success,
    ).toBe(false);
  });

  it("GivenAnOverview_WhenParsed_ThenKept_AndAnOlderDraftWithoutOneStillParses", () => {
    const overview = { what: "Runs log.", why: "Andy tracks load.", how: "Form first." };
    expect(EpicBreakdownProposal.parse({ ...valid, overview }).overview).toEqual(overview);
    expect(EpicBreakdownProposal.parse(valid).overview).toBeUndefined();
    expect(EpicBreakdownProposal.safeParse({ ...valid, overview: { what: "x" } }).success).toBe(
      false,
    );
    const long = "a".repeat(BREAKDOWN_LIMITS.overviewLine + 1);
    expect(
      EpicBreakdownProposal.safeParse({ ...valid, overview: { ...overview, why: long } }).success,
    ).toBe(false);
  });

  it("GivenNoQuestions_WhenParsed_ThenTheyDefaultToNone", () => {
    expect(EpicBreakdownProposal.parse(valid).questions).toEqual([]);
  });

  it("GivenAWellFormedQuestion_WhenParsed_ThenAccepted", () => {
    expect(EpicBreakdownProposal.safeParse({ ...valid, questions: [question] }).success).toBe(true);
  });

  it("GivenABadQuestion_WhenParsed_ThenRejected", () => {
    const bad = [
      { ...question, question: "Strava sync" },
      { ...question, context: "" },
      { ...question, options: [question.options[0]] },
      { ...question, recommendation: { answer: "Maybe", reason: "x" } },
    ];
    for (const q of bad) {
      expect(EpicBreakdownProposal.safeParse({ ...valid, questions: [q] }).success).toBe(false);
    }
    const six = Array.from({ length: BREAKDOWN_LIMITS.questions + 1 }, () => question);
    expect(EpicBreakdownProposal.safeParse({ ...valid, questions: six }).success).toBe(false);
  });

  it("GivenAValidProposal_WhenParsed_ThenAccepted", () => {
    expect(EpicBreakdownProposal.safeParse(valid).success).toBe(true);
  });

  it("GivenThirtyTicketsWithTheLastBlockedByTheFirst_WhenParsed_ThenAccepted", () => {
    // AI-472: the cap is 30, so an epic can draft well past the old 12 in one proposal.
    expect(BREAKDOWN_LIMITS.tickets).toBe(30);
    const tickets = Array.from({ length: 30 }, (_, i) =>
      ticket({ blockedBy: i === 29 ? [0] : [] }),
    );
    expect(EpicBreakdownProposal.safeParse({ summary: "x", tickets }).success).toBe(true);
  });

  it("GivenMoreTicketsThanTheCap_WhenParsed_ThenRefused", () => {
    const tickets = Array.from({ length: BREAKDOWN_LIMITS.tickets + 1 }, () => ticket());
    expect(EpicBreakdownProposal.safeParse({ summary: "x", tickets }).success).toBe(false);
  });

  it("GivenAnEpicDrafted_WhenParsed_ThenRefused", () => {
    const tickets = [ticket({ type: "epic" as DraftedTicket["type"] })];
    expect(EpicBreakdownProposal.safeParse({ summary: "x", tickets }).success).toBe(false);
  });

  it("GivenTicketsBlockingEachOtherInACycle_WhenParsed_ThenRefused", () => {
    const tickets = [ticket({ blockedBy: [1] }), ticket({ blockedBy: [0] })];
    const parsed = EpicBreakdownProposal.safeParse({ summary: "x", tickets });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message)).toContain(
      "children block each other in a cycle",
    );
  });

  it("GivenABlockerOutsideTheList_WhenParsed_ThenRefused", () => {
    const tickets = [ticket({ blockedBy: [3] })];
    expect(EpicBreakdownProposal.safeParse({ summary: "x", tickets }).success).toBe(false);
  });

  it("GivenAnExtraField_WhenParsed_ThenRefused", () => {
    const parsed = EpicBreakdownProposal.safeParse({ ...valid, createTickets: true });
    expect(parsed.success).toBe(false);
  });
});

describe("EpicBreakdownDecision", () => {
  it("GivenAnApprovalWithASplitChoice_WhenParsed_ThenKept_AndOutOfRangeRefused_AI638", () => {
    expect(EpicBreakdownDecision.parse({ decision: "approved", split: [1] })).toMatchObject({
      split: [1],
    });
    expect(EpicBreakdownDecision.parse({ decision: "approved" })).not.toHaveProperty("split");
    expect(
      EpicBreakdownDecision.safeParse({ decision: "approved", split: [BREAKDOWN_LIMITS.split] })
        .success,
    ).toBe(false);
  });

  it("GivenASendBackWithoutANote_WhenParsed_ThenRefused", () => {
    expect(EpicBreakdownDecision.safeParse({ decision: "rejected", reason: " " }).success).toBe(
      false,
    );
    expect(EpicBreakdownDecision.safeParse({ decision: "approved" }).success).toBe(true);
  });
});

describe("direct drafts (AI-527)", () => {
  it("GivenTheModelsSchema_ThenItMatchesTheAgentsTicketFieldsAndQuestionsAreOptional", () => {
    const direct = epicBreakdownProposalJsonSchema() as {
      required: string[];
      additionalProperties: boolean;
      properties: { tickets: { items: { required: string[] } } };
    };
    // AI-636: the tool requires the overview; the stored-draft parse doesn't.
    expect(direct.required).toEqual(["overview", "summary", "tickets"]);
    expect(direct.additionalProperties).toBe(false);
    expect([...direct.properties.tickets.items.required].sort()).toEqual(
      [...(item.required as string[])].sort(),
    );
    expect(direct).not.toHaveProperty("$schema");
  });

  it("GivenATaskResult_ThenItCarriesTheRunIdAndWhy", () => {
    const parsed = EpicDraftResult.parse({
      kind: "task",
      runId: "run-1",
      reason: "the Claude API key is not set",
    });
    expect(parsed.kind).toBe("task");
    expect(EpicDraftResult.safeParse({ kind: "done", reply: "x" }).success).toBe(false);
  });
});
