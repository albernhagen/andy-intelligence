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
// The workflow files managed repos get (AI-1322): their callers of this repo's workflows.
const TEMPLATE_DIR = join(import.meta.dirname, "../template/.github/workflows");
const PLATFORM_CALL =
  /^ {4}uses:\s*albernhagen\/andy-intelligence\/\.github\/workflows\/([\w.-]+\.ya?ml)@main\s*$/m;
const yml = (dir) => readdirSync(dir).filter((f) => f.endsWith(".yml"));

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

  it("GivenTheManagedRepoWorkflows_WhenChecked_ThenNoJobReadsTheTokenBare", () => {
    const files = yml(TEMPLATE_DIR);
    expect(files).toEqual(expect.arrayContaining(["agent-run.yml", "system-security-review.yml"]));
    const bad = files.flatMap((f) =>
      unguardedJobs(readFileSync(join(TEMPLATE_DIR, f), "utf8")).map((j) => `${f}: ${j}`),
    );
    expect(bad).toEqual([]);
  });

  it("GivenAPlatformWorkflowManagedReposCall_WhenChecked_ThenEveryJobReadingTheTokenNamesAnEnvironment", () => {
    const called = yml(TEMPLATE_DIR).flatMap((f) => {
      const m = PLATFORM_CALL.exec(readFileSync(join(TEMPLATE_DIR, f), "utf8"));
      return m?.[1] ? [m[1]] : [];
    });
    expect(called).toEqual(
      expect.arrayContaining([
        "claude-executor.yml",
        "system-security-review-run.yml",
        "review-dispatch-run.yml",
      ]),
    );
    for (const f of called) {
      expect(unguardedJobs(readFileSync(join(DIR, f), "utf8")), f).toEqual([]);
    }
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
    platform:
      "jobs:\n  a:\n    uses: albernhagen/andy-intelligence/.github/workflows/x.yml@main\n    secrets:\n      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n  b:\n    uses: albernhagen/andy-intelligence/.github/workflows/x.yml@main # pinned\n    secrets: inherit\n",
    platformOtherRef:
      "jobs:\n  a:\n    uses: albernhagen/andy-intelligence/.github/workflows/x.yml@feature\n    secrets: inherit\n",
    platformFork:
      "jobs:\n  a:\n    uses: albernhagen/andy-intelligence-fork/.github/workflows/x.yml@main\n    secrets: inherit\n",
    platformPrefix:
      "jobs:\n  a:\n    uses: evil/albernhagen/andy-intelligence/.github/workflows/x.yml@main\n    secrets: inherit\n",
    platformRefSuffix:
      "jobs:\n  a:\n    uses: albernhagen/andy-intelligence/.github/workflows/x.yml@main-old\n    secrets: inherit\n",
    topEnv:
      "env:\n  T: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\njobs:\n  a:\n    environment: agent\n",
  };

  it("GivenLayoutsTheReaderDoesNotKnow_WhenChecked_ThenTheFileIsNotRead", () => {
    expect(unguardedJobs(layouts.plain)).toEqual(["a"]);
    expect(unguardedJobs(layouts.called)).toEqual([]);
    expect(unguardedJobs(layouts.crossRepo)).toEqual(["a"]);
    // AI-1322: this repo's workflow at main is read here; any other repo or ref is not.
    expect(unguardedJobs(layouts.platform)).toEqual([]);
    for (const text of [
      layouts.platformOtherRef,
      layouts.platformFork,
      layouts.platformPrefix,
      layouts.platformRefSuffix,
    ]) {
      expect(unguardedJobs(text)).toEqual(["a"]);
    }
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
      ...yml(DIR).map((f) => readFileSync(join(DIR, f), "utf8")),
      ...yml(TEMPLATE_DIR).map((f) => readFileSync(join(TEMPLATE_DIR, f), "utf8")),
    ];
    for (const text of texts) expect(checkCopy(text)).toEqual(unguardedJobs(text));
    expect(CHECK_UNREAD).toBe(UNREAD_JOBS);
  });
});
