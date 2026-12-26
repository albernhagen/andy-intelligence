// AI-1268 (ADR-0608): every job that reads the Claude token names an environment, so the token can
// leave the repo secrets (AI-1274) without breaking a workflow. A job that calls a reusable
// workflow (`uses:`) is covered by that workflow's own jobs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsReadingTheTokenBare as unguardedJobs } from "../packages/domain/src/claude-token-jobs.ts";

const DIR = join(import.meta.dirname, "../.github/workflows");

describe("Claude token environments", () => {
  it("GivenAJobReadingTheTokenWithNoEnvironment_WhenChecked_ThenItIsNamed", () => {
    const text = [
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
    ].join("\n");
    expect(unguardedJobs(text)).toEqual(["c"]);
  });

  it("GivenTheRepoWorkflows_WhenChecked_ThenEveryJobReadingTheTokenNamesAnEnvironment", () => {
    const bad = readdirSync(DIR)
      .filter((f) => f.endsWith(".yml"))
      .flatMap((f) => unguardedJobs(readFileSync(join(DIR, f), "utf8")).map((j) => `${f}: ${j}`));
    expect(bad).toEqual([]);
  });
});
