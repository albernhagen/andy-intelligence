import { describe, expect, it } from "vitest";
import { jobsReadingTheTokenBare, workflowJobs } from "./claude-token-jobs";

describe("jobsReadingTheTokenBare (AI-1274)", () => {
  it("GivenJobs_WhenRead_ThenOnlyBareReadersAreNamed", () => {
    const text = [
      "on: push",
      "jobs:",
      "  a:",
      "    environment: review",
      "    steps:",
      "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      "  b:",
      "    steps:",
      "      # CLAUDE_CODE_OAUTH_TOKEN in a comment only",
      "  c:",
      "    steps:",
      "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      "  d:",
      "    uses: ./.github/workflows/x.yml",
      "    secrets:",
      "      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      "env:",
      "  E: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    ].join("\n");
    expect(jobsReadingTheTokenBare(text)).toEqual(["c"]);
  });

  it("GivenNoJobsBlock_WhenRead_ThenNone", () => {
    expect(workflowJobs("name: x\non: push\n")).toEqual([]);
  });
});
