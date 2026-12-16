import { describe, expect, it } from "vitest";
import { PlanChangeMilestone, planChangeProposalJsonSchema } from "./plan-change";

/** AI-774: the plan change's schema rules. */

describe("PlanChangeProposal (AI-774)", () => {
  it("gives the model a JSON Schema with every part required", () => {
    const schema = planChangeProposalJsonSchema() as { required?: string[] };
    expect(schema.required).toEqual(
      expect.arrayContaining(["overview", "milestones", "ticketsFor", "tickets", "questions"]),
    );
  });

  it("names the milestone for a change or drop, and none for an add", () => {
    const base = { name: "M2", outcome: "Weekly runs.", epics: [] };
    expect(
      PlanChangeMilestone.safeParse({ ...base, action: "add", milestoneId: null }).success,
    ).toBe(true);
    expect(
      PlanChangeMilestone.safeParse({ ...base, action: "add", milestoneId: "m1" }).success,
    ).toBe(false);
    expect(
      PlanChangeMilestone.safeParse({ ...base, action: "drop", milestoneId: null }).success,
    ).toBe(false);
    const dropWithEpic = {
      ...base,
      action: "drop",
      milestoneId: "m1",
      epics: [{ title: "Chart", outcome: "A chart." }],
    };
    expect(PlanChangeMilestone.safeParse(dropWithEpic).success).toBe(false);
  });
});
