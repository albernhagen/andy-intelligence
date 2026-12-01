import { describe, expect, it } from "vitest";
import {
  IdeateChatProposal,
  IdeateChatStreamEvent,
  IdeateChatTurnRequest,
  ideateChatProposalJsonSchema,
} from "./ideate-chat";

/** AI-433: the ideate chat's schemas. */

const proposal = {
  summary: "Weekly totals by email.",
  epic: {
    title: "Get a weekly summary by email",
    outcome: "Andy gets Monday's totals without opening the app.",
    body: "Runners forget to look. Send the week's totals on Monday.",
    acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
    slices: [{ title: "Totals query", summary: "Sum distance and time per week." }],
  },
  spec: { path: "specs/weekly-summary.md", markdown: "# Weekly summary\n\n## Problem\n…" },
};

describe("ideate chat schemas", () => {
  it("GivenTheEpicTool_ThenItsSchemaIsAStrictObjectWithEpicAndSpecRequired", () => {
    const schema = ideateChatProposalJsonSchema();
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["summary", "epic", "spec"],
    });
    expect(JSON.stringify(schema)).toContain("acceptanceCriteria");
    expect(JSON.stringify(schema).length).toBeLessThan(4_000);
  });

  it("GivenAProposal_ThenItParses_AndABadSpecPathOrAQuestionFieldIsRefused", () => {
    expect(IdeateChatProposal.safeParse(proposal).success).toBe(true);
    expect(
      IdeateChatProposal.safeParse({
        ...proposal,
        spec: { ...proposal.spec, path: "docs/../secrets.md" },
      }).success,
    ).toBe(false);
    expect(IdeateChatProposal.safeParse({ ...proposal, outcome: "question" }).success).toBe(false);
    expect(IdeateChatProposal.safeParse({ ...proposal, epic: undefined }).success).toBe(false);
  });

  it("GivenAMessage_ThenItIsTrimmed_AndAnEmptyOrLongOneIsRefused", () => {
    expect(IdeateChatTurnRequest.parse({ message: "  weekly email " }).message).toBe(
      "weekly email",
    );
    expect(IdeateChatTurnRequest.safeParse({ message: " " }).success).toBe(false);
    expect(IdeateChatTurnRequest.safeParse({ message: "x".repeat(4_001) }).success).toBe(false);
  });

  it("GivenStreamEvents_ThenTextResultAndErrorParse", () => {
    expect(IdeateChatStreamEvent.safeParse({ type: "text", text: "Hi" }).success).toBe(true);
    expect(
      IdeateChatStreamEvent.safeParse({ type: "result", result: { kind: "off", reason: "no key" } })
        .success,
    ).toBe(true);
    expect(IdeateChatStreamEvent.safeParse({ type: "fetch", url: "x", ok: true }).success).toBe(
      false,
    );
  });
});
