import { describe, expect, it } from "vitest";
import {
  BriefChatDraftInput,
  BriefChatStreamEvent,
  BriefChatTurnRequest,
  briefChatDraftJsonSchema,
} from "./brief-chat";

/** AI-421: the brief chat's schemas. */

const answers = {
  idea: "A tool",
  problem: "",
  users: "",
  business: "",
  vision: "",
  goals: ["Ship"],
  nonGoals: [],
  stack: "",
  cloud: "",
  environments: "",
  constraints: "",
  qualityBar: "",
  design: "",
  openQuestions: [],
};

describe("brief chat schemas", () => {
  it("GivenTheDraftTool_ThenItsSchemaIsAStrictObjectWithoutResearchRequired", () => {
    const schema = briefChatDraftJsonSchema();
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["answers", "questions"],
    });
    expect(JSON.stringify(schema).length).toBeLessThan(8_000);
  });

  it("GivenADraftWithoutResearch_ThenItParses_AndAStringQuestionIsRefused", () => {
    const question = {
      question: "Who pays?",
      required: false,
      context: "The notes don't say.",
      options: [
        { label: "Nobody", consequence: "No billing." },
        { label: "Subscribers", consequence: "Billing in v1." },
      ],
      recommendation: { answer: "Nobody", reason: "Only Andy uses it." },
    };
    expect(BriefChatDraftInput.safeParse({ answers, questions: [question] }).success).toBe(true);
    // AI-502: questions are decisions with options now, not one-line strings.
    expect(BriefChatDraftInput.safeParse({ answers, questions: ["Who pays?"] }).success).toBe(
      false,
    );
    expect(BriefChatDraftInput.safeParse({ answers, questions: [], sources: [] }).success).toBe(
      false,
    );
  });

  it("GivenABlankMessage_ThenRefused", () => {
    expect(BriefChatTurnRequest.safeParse({ message: "  " }).success).toBe(false);
    expect(BriefChatTurnRequest.safeParse({ message: "hi", extra: 1 }).success).toBe(false);
  });

  it("GivenStreamEvents_ThenEachKindParses", () => {
    for (const e of [
      { type: "text", text: "x" },
      { type: "fetch", url: "https://a.com", ok: true },
      { type: "result", result: { kind: "off", reason: "no key" } },
      { type: "error", error: "busy" },
    ]) {
      expect(BriefChatStreamEvent.safeParse(e).success).toBe(true);
    }
  });
});
