import { describe, expect, it } from "vitest";
import { Run } from "./index";

describe("what is left of Shape an idea (AI-779)", () => {
  it("GivenAStoredIdeateRun_WhenRead_ThenItsStepAndIdeaStillParse", () => {
    expect(Run.shape.idea.parse("A weekly summary")).toBe("A weekly summary");
    expect(Run.shape.step.parse("ideate")).toBe("ideate");
    expect(Run.shape.step.parse("ideate-chat")).toBe("ideate-chat");
  });
});
