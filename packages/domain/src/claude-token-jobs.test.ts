import { describe, expect, it } from "vitest";
import { UNREAD_JOBS, jobsReadingTheTokenBare, workflowJobs } from "./claude-token-jobs";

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
    // A workflow-level env after the jobs reaches every job with no environment: not read.
    expect(jobsReadingTheTokenBare(text)).toEqual(["c", UNREAD_JOBS]);
  });

  it("GivenNoJobsBlock_WhenRead_ThenNone", () => {
    expect(workflowJobs("name: x\non: push\n")).toEqual([]);
  });
});
