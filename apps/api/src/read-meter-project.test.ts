import { describe, expect, it } from "vitest";
import { projectOfToolArgs } from "./mcp/endpoint";
import { asCaller, currentProject, measureReads, noteProject, projectOfPath } from "./read-meter";

/** AI-1060: the project a piece of work is for, for GitHub calls per project. */
describe("current project (AI-1060)", () => {
  it("GivenNoMeter_WhenAsked_ThenNone", () => {
    expect(currentProject()).toBeNull();
  });

  it("GivenNestedMeters_WhenAsked_ThenTheInnermostNamedOneWins", async () => {
    const seen = await measureReads(
      () =>
        asCaller("webhook push: gate", async () => {
          const outer = currentProject();
          noteProject("medi");
          return [outer, currentProject()];
        }),
      "dispatch",
      "ai",
    );
    expect(seen.value).toEqual(["ai", "medi"]);
  });

  it("GivenAProjectPath_WhenParsed_ThenItsIdElseNone", () => {
    expect(projectOfPath("/api/projects/ai/dashboard")).toBe("ai");
    expect(projectOfPath("/api/projects/medi")).toBe("medi");
    expect(projectOfPath("/api/dashboard")).toBeUndefined();
    expect(projectOfPath("/api/projects/AI/x")).toBeUndefined();
  });

  it("GivenToolArgs_WhenParsed_ThenTheProjectOrTheTicketsProject", () => {
    expect(projectOfToolArgs({ project: "AI" })).toBe("ai");
    expect(projectOfToolArgs({ ticket: "MEDI-12" })).toBe("medi");
    expect(projectOfToolArgs({ ticket: "not a key" })).toBeNull();
    expect(projectOfToolArgs({ project: "../x" })).toBeNull();
    expect(projectOfToolArgs(undefined)).toBeNull();
  });
});
