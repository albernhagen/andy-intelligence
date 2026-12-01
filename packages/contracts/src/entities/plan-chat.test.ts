import { describe, expect, it } from "vitest";
import {
  PlanChatProposalInput,
  PlanChatStreamEvent,
  PlanChatTurnRequest,
  planChatProposalJsonSchema,
} from "./plan-chat";

/** AI-432: the plan chat's schemas. */

const milestone = {
  title: "Walking skeleton",
  goal: "Andy signs in and sees one run.",
  doneWhen: ["The dev URL loads"],
  slices: ["Sign-in"],
  case: { serves: "Andy", expectedReturn: "A page that loads.", cheapestTest: "Deploy hello." },
};

describe("plan chat schemas", () => {
  it("GivenThePlanTool_ThenItsSchemaIsAStrictObjectWithEveryCaseRequired", () => {
    const schema = planChatProposalJsonSchema();
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["summary", "milestones"],
    });
    expect(JSON.stringify(schema)).toContain("cheapestTest");
    expect(JSON.stringify(schema).length).toBeLessThan(4_000);
  });

  it("GivenAMilestoneWithoutItsCase_ThenRefused", () => {
    expect(
      PlanChatProposalInput.safeParse({ summary: "One.", milestones: [milestone] }).success,
    ).toBe(true);
    const bare = { ...milestone, case: undefined };
    expect(PlanChatProposalInput.safeParse({ summary: "One.", milestones: [bare] }).success).toBe(
      false,
    );
    expect(PlanChatProposalInput.safeParse({ summary: "One.", milestones: [] }).success).toBe(
      false,
    );
  });

  it("GivenNoMessage_ThenItReadsAsEmpty_AndALongOneIsRefused", () => {
    expect(PlanChatTurnRequest.parse({})).toEqual({ message: "" });
    expect(PlanChatTurnRequest.parse({ message: "  fewer milestones " }).message).toBe(
      "fewer milestones",
    );
    expect(PlanChatTurnRequest.safeParse({ message: "x".repeat(8_001) }).success).toBe(false);
  });

  it("GivenStreamEvents_ThenTextResultAndErrorParse", () => {
    expect(PlanChatStreamEvent.safeParse({ type: "text", text: "Hi" }).success).toBe(true);
    expect(
      PlanChatStreamEvent.safeParse({ type: "result", result: { kind: "off", reason: "no key" } })
        .success,
    ).toBe(true);
    expect(PlanChatStreamEvent.safeParse({ type: "fetch", url: "x", ok: true }).success).toBe(
      false,
    );
  });
});
