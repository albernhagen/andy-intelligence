import { describe, expect, it } from "vitest";
import { IDEATE_LIMITS } from "./ideate";
import { EPIC_OUTCOME_MAX, Run } from "./index";

describe("what is left of Shape an idea (AI-779)", () => {
  it("GivenTheEpicOutcomeCap_WhenCompared_ThenItEqualsTheIdeateCap", () => {
    expect(IDEATE_LIMITS.outcome).toBe(EPIC_OUTCOME_MAX);
  });

  it("GivenAStoredIdeateRun_WhenRead_ThenItsStepAndIdeaStillParse", () => {
    expect(Run.shape.idea.parse("A weekly summary")).toBe("A weekly summary");
    expect(Run.shape.step.parse("ideate")).toBe("ideate");
    expect(Run.shape.step.parse("ideate-chat")).toBe("ideate-chat");
  });
});
