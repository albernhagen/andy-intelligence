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

  it("GivenADraftWithoutResearch_ThenItParses_AndAMultiLineQuestionIsRefused", () => {
    expect(BriefChatDraftInput.safeParse({ answers, questions: ["Who pays?"] }).success).toBe(true);
    expect(BriefChatDraftInput.safeParse({ answers, questions: ["Who\nA: pays?"] }).success).toBe(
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
