import { describe, expect, it } from "vitest";
import { ProjectPatch } from "../ports";
import { Project, RefineGap } from "./index";
import {
  RefineChatProposal,
  RefineChatStreamEvent,
  RefineChatTurnRequest,
  refineChatProposalJsonSchema,
} from "./refine-chat";

/** AI-436: the refine chat's schemas. */

const gap = {
  question: "Which day should the email go out?",
  assumption: "Monday.",
  context: "The email needs a day. None is sent today. The build schedules it.",
  options: [{ label: "Monday", consequence: "Matches the brief." }],
  recommendation: { answer: "Monday", reason: "The brief says so." },
  cost: "direction",
  confidence: "sure",
};
const proposal = {
  summary: "Email weekly totals.",
  type: "feature",
  size: "S",
  sizeReason: "One job.",
  risk: "low",
  riskReason: "One area.",
  confidence: "high",
  confidenceReason: "Clear ask.",
  productImpact: "medium",
  productImpactReason: "A new email.",
  architectureImpact: "low",
  architectureImpactReason: "One job.",
  outOfScope: [],
  touches: [],
  body: null,
  acceptanceCriteria: ["WHEN it is Monday the system shall email the totals"],
  gaps: [gap],
};

describe("refine chat schemas", () => {
  it("GivenTheProposalTool_ThenItsSchemaIsAStrictObjectWithEveryFieldRequired", () => {
    const schema = refineChatProposalJsonSchema();
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(schema.required).toEqual(expect.arrayContaining(["size", "risk", "gaps", "body"]));
    expect(JSON.stringify(schema).length).toBeLessThan(6_000);
  });

  it("GivenAProposal_ThenItParses_AndAnEpicNoCriteriaOrABadGapIsRefused", () => {
    expect(RefineChatProposal.safeParse(proposal).success).toBe(true);
    // A chat gap is a refine gap, field for field, so the gate takes it as it is.
    expect(RefineGap.safeParse(gap).success).toBe(true);
    expect(RefineChatProposal.safeParse({ ...proposal, type: "epic" }).success).toBe(false);
    expect(RefineChatProposal.safeParse({ ...proposal, acceptanceCriteria: [] }).success).toBe(
      false,
    );
    expect(RefineChatProposal.safeParse({ ...proposal, extra: 1 }).success).toBe(false);
    const noMark = { ...gap, question: "Which day" };
    expect(RefineChatProposal.safeParse({ ...proposal, gaps: [noMark] }).success).toBe(false);
    const offList = { ...gap, recommendation: { answer: "Sunday", reason: "Earlier." } };
    expect(RefineChatProposal.safeParse({ ...proposal, gaps: [offList] }).success).toBe(false);
  });

  it("GivenARequestOrAnEvent_ThenItIsChecked_AndAProjectStartsWithNoRefineChat", () => {
    expect(RefineChatTurnRequest.safeParse({ message: "  " }).success).toBe(false);
    expect(RefineChatTurnRequest.parse({ message: " hi " })).toEqual({ message: "hi" });
    expect(RefineChatStreamEvent.safeParse({ type: "text", text: "a" }).success).toBe(true);
    expect(RefineChatStreamEvent.safeParse({ type: "nope" }).success).toBe(false);
    expect(Project.shape.refineChat.parse(undefined)).toBeNull();
    expect(ProjectPatch.safeParse({ refineChat: null }).success).toBe(true);
  });
});
