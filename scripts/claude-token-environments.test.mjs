// AI-1268 (ADR-0608): every job that reads the Claude token names an environment, so the token can
// leave the repo secrets (AI-1274) without breaking a workflow. A job that calls a reusable
// workflow (`uses:`) is covered by that workflow's own jobs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  UNREAD_JOBS,
  jobsReadingTheTokenBare as unguardedJobs,
} from "../packages/domain/src/claude-token-jobs.ts";
import {
  UNREAD_JOBS as CHECK_UNREAD,
  jobsReadingTheTokenBare as checkCopy,
} from "../platform/actions/review-owner-check/bare-jobs.mjs";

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

describe("the review check's copy of the reader (AI-1274)", () => {
  const layouts = {
    plain: "jobs:\n  a:\n    steps:\n      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n",
    called:
      "on:\n  workflow_call:\n    secrets:\n      CLAUDE_CODE_OAUTH_TOKEN:\n        required: true\njobs:\n  a:\n    environment: agent\n    steps:\n      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n",
    fourSpaces:
      "jobs:\n    a:\n        steps:\n            - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n",
    tabs: "jobs:\n\ta:\n\t\tsteps:\n\t\t\t- run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n",
    noJobs: "env:\n  T: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n",
    quoted:
      'jobs:\n  a:\n    environment: agent\n  "b":\n    steps:\n      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n',
    crossRepo:
      "jobs:\n  a:\n    uses: other/repo/.github/workflows/x.yml@main\n    secrets: inherit\n",
    topEnv:
      "env:\n  T: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\njobs:\n  a:\n    environment: agent\n",
  };

  it("GivenLayoutsTheReaderDoesNotKnow_WhenChecked_ThenTheFileIsNotRead", () => {
    expect(unguardedJobs(layouts.plain)).toEqual(["a"]);
    expect(unguardedJobs(layouts.called)).toEqual([]);
    expect(unguardedJobs(layouts.crossRepo)).toEqual(["a"]);
    for (const text of [
      layouts.fourSpaces,
      layouts.tabs,
      layouts.noJobs,
      layouts.topEnv,
      layouts.quoted,
    ]) {
      expect(unguardedJobs(text)).toEqual([UNREAD_JOBS]);
    }
  });

  it("GivenEveryLayoutAndRepoWorkflow_WhenBothCopiesRead_ThenTheyAgree", () => {
    const texts = [
      ...Object.values(layouts),
      ...readdirSync(DIR)
        .filter((f) => f.endsWith(".yml"))
        .map((f) => readFileSync(join(DIR, f), "utf8")),
    ];
    for (const text of texts) expect(checkCopy(text)).toEqual(unguardedJobs(text));
    expect(CHECK_UNREAD).toBe(UNREAD_JOBS);
  });
});
