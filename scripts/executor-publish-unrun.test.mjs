import { describe, expect, it } from "vitest";
import { prSectionProblems } from "../packages/domain/src/release-note.ts";
import { pullRequest } from "./executor-publish-body.mjs";

const bodyWith = (unrunChecks) =>
  pullRequest({
    controlPlaneUrl: "https://ai.andybernhagen.com",
    projectId: "ai",
    ticketKey: "AI-3",
    ticketTitle: "Build run",
    runId: "run1",
    model: "sonnet",
    report: {
      status: "succeeded",
      output: {
        summary: "Adds the board.",
        plan: {
          files: ["a.ts"],
          steps: ["Write it"],
          tests: [],
          riskiestStep: "Ordering",
          rejectedAlternatives: [],
        },
        deviations: [],
        verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
        failingTestFiles: [],
        unrunChecks,
      },
    },
  }).body;

describe("AI-1557: checks the build couldn't run, in the PR description", () => {
  it("GivenUnrunChecks_WhenThePrIsWritten_ThenItNamesThemUnderHowVerified", () => {
    const body = bodyWith([
      { command: "make staticcheck", kind: "command", reason: "No download\nfor `tool` @andy" },
      { command: "the `board`\n## Risks at 360 px", kind: "browser", reason: "" },
      { kind: "command", reason: "no command" },
      null,
    ]);
    const at = body.indexOf("### Not run in the build");
    const section = body.slice(at, body.indexOf("## Plan"));
    expect(section.trim().split("\n").slice(2)).toEqual([
      // A zero-width space breaks the mention.
      `- \`make staticcheck\`: No download for \`tool\` @${String.fromCodePoint(0x200b)}andy`,
      "- `the 'board' ## Risks at 360 px`",
    ]);
    expect(body.indexOf("## How verified")).toBeLessThan(at);
    expect(prSectionProblems(body)).toEqual([]);
  });

  it("GivenEveryCheckRan_WhenThePrIsWritten_ThenNoNotRunSection", () => {
    for (const unrunChecks of [undefined, [], "x"]) {
      expect(bodyWith(unrunChecks)).not.toContain("Not run in the build");
    }
  });
});
