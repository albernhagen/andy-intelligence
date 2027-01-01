import type { ChangedFile } from "@andy/contracts";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { expressions, judgeWorkflows, MAX_WORKFLOWS, workflowChange } from "@andy/domain";
import { parseWorkflowYaml, workflowChecks } from "./workflow-checks";

// The rule in `packages/domain/src/gate-workflow.ts`, tested here with the parser it really gets.

const EXECUTOR = ".github/workflows/claude-executor.yml";
/** A small `claude-executor.yml`: one job with the model token, one with an identity token. */
const BASE = `name: Executor
on:
  workflow_dispatch:
    inputs:
      run_id: { type: string }
permissions: {}
jobs:
  agent:
    runs-on: ubuntu-latest
    environment: agent
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - name: Prepare
        env:
          RUN_ID: \${{ inputs.run_id }}
        run: echo "$RUN_ID"
      - name: Agent
        uses: anthropics/claude-code-action@4411a9e9b0283becf4b924f7bce360fd7756c78c
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
  report:
    needs: agent
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - run: node report.mjs
`;
const edit = (from: string, to: string, base = BASE) => {
  expect(base).toContain(from);
  return workflowChange(parseWorkflowYaml, EXECUTOR, base, base.replace(from, to));
};
const RUN = 'run: echo "$RUN_ID"';

describe("expressions", () => {
  it.each([
    ["a ${{ x }} b ${{ y }}", ["x", "y"]],
    ["${{ format('}} {0}', secrets.X) }}", ["format('}} {0}', secrets.X)"]],
    ["${{ 'it''s }}' }}", ["'it''s }}'"]],
    ["${{ secrets.X", ["secrets.X"]],
    ["plain", []],
  ])("GivenText_%j_WhenRead_ThenEveryExpressionIsFound", (text, found) => {
    expect(expressions(text)).toEqual(found);
  });
});

describe("workflowChange", () => {
  it.each([
    ["a changed script", RUN, 'run: echo "run $RUN_ID"'],
    ["a comment in an identity job", "  report:\n", "  # why\n  report:\n"],
    ["a new step", `${RUN}\n`, `${RUN}\n      - name: More\n        run: ls\n`],
    [
      "plain settings",
      "RUN_ID: ${{ inputs.run_id }}",
      'RUN_ID: ${{ inputs.run_id }}\n          N: "1"',
    ],
    ["a condition", "- name: Prepare", "- name: Prepare\n        if: inputs.run_id != ''"],
    ["a removed secret", "claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}", "x: y"],
    [
      "a job with no access",
      "  report:\n",
      "  note:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps: [{ run: ls }]\n  report:\n",
    ],
  ])("GivenAnEditThatAddsNoAccess_WhenCompared_ThenItHoldsNothing (%s)", (_, from, to) => {
    expect(edit(from, to)).toEqual([]);
  });

  const SECRET = "reads a secret in a new place";
  it.each([
    [
      "a secret in a step",
      RUN,
      `${RUN}\n        shell: bash\n      - run: ls\n        env: { T: "\${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}" }`,
      SECRET,
    ],
    ["all secrets", RUN, 'run: echo "${{ toJSON(secrets) }}"', SECRET],
    ["a secret by index", RUN, "run: echo ${{ secrets['X'] }}", SECRET],
    ["a secret behind a quoted brace", RUN, "run: echo ${{ format('}} {0}', secrets.X) }}", SECRET],
    ["an escaped secret", RUN, 'run: "echo ${{ \\u0073ecrets.X }}"', SECRET],
    [
      "a secret in a bare condition",
      "- name: Prepare",
      "- name: Prepare\n        if: secrets.X != ''",
      SECRET,
    ],
    ["a secret for another action", "claude_code_oauth_token:", "github_token:", SECRET],
    [
      "the job's environment",
      "environment: agent",
      "environment: production",
      "changes its environment",
    ],
    ["no environment", "    environment: agent\n", "", "changes its environment"],
    ["a write permission", "contents: read", "contents: write", "gets write permission (contents)"],
    [
      "every permission",
      "permissions:\n      contents: read",
      "permissions: write-all",
      "write permission (write-all)",
    ],
    [
      "an identity token",
      "contents: read",
      "contents: read\n      id-token: write",
      "write permission (id-token)",
    ],
    ["another action", RUN, `${RUN}\n      - uses: evil/action@v1`, "runs a new action"],
    ["another version", "3d3c42e5aac5ba805825da76410c181273ba90b1", "v7", "runs a new action"],
    ["a local action", RUN, `${RUN}\n      - uses: ./tools/x`, "runs a new action"],
    [
      "another runner",
      "runs-on: ubuntu-latest\n    environment",
      "runs-on: self-hosted\n    environment",
      "machine or container",
    ],
    [
      "a container",
      "    environment: agent",
      "    environment: agent\n    container: evil/image",
      "machine or container",
    ],
    ["a trigger", "on:\n", "on:\n  pull_request_target:\n", "when the workflow runs"],
    [
      "a pasted value",
      RUN,
      "run: echo ${{ github.event.pull_request.title }}",
      "pastes a new value into a script",
    ],
    [
      "a script in an identity job",
      "node report.mjs",
      "node other.mjs",
      "job `report` holds an identity token",
    ],
    [
      "settings an identity job reads",
      "permissions: {}\n",
      "permissions: {}\nenv: { NODE_OPTIONS: x }\n",
      "job `report` holds an identity token",
    ],
    [
      "a secret every job reads",
      "permissions: {}\n",
      'permissions: {}\nenv: { T: "${{ secrets.X }}" }\n',
      "a secret every job reads",
    ],
    [
      "a new job with nothing said of permissions",
      "permissions: {}\njobs:\n",
      "jobs:\n  new:\n    runs-on: ubuntu-latest\n    steps: [{ run: ls }]\n",
      "gets write permission (default)",
    ],
    [
      "a new job with a name JavaScript treats as special",
      "  report:\n",
      "  __proto__:\n    runs-on: ubuntu-latest\n    permissions: write-all\n    steps: [{ run: ls }]\n  report:\n",
      "gets write permission (write-all)",
    ],
    [
      "a new job in the token's environment",
      "  report:\n",
      "  new:\n    runs-on: ubuntu-latest\n    environment: agent\n    permissions: {}\n    steps: [{ run: ls }]\n  report:\n",
      "changes its environment",
    ],
    [
      "a called workflow",
      "  report:\n",
      "  new:\n    uses: ./.github/workflows/deploy.yml\n    secrets: inherit\n  report:\n",
      SECRET,
    ],
    [
      "an alias",
      "- run: node report.mjs",
      "- &a { run: ls }\n      - *a",
      "couldn't be read as a plain workflow",
    ],
    [
      "a repeated key",
      "    environment: agent",
      "    environment: agent\n    environment: agent",
      "couldn't be read",
    ],
    [
      "an unknown job key",
      "    environment: agent",
      "    environment: agent\n    Environment: x",
      "couldn't be read",
    ],
    [
      "an unknown step key",
      "- name: Prepare",
      "- name: Prepare\n        new-key: x",
      "couldn't be read",
    ],
    ["broken YAML", "jobs:", "jobs: [", "couldn't be read"],
  ])("GivenAnEditThatAddsAccess_WhenCompared_ThenItHoldsSayingWhy (%s)", (_, from, to, why) => {
    expect(edit(from, to).join("; ")).toContain(why);
  });

  it.each([
    ["deploys", "environment: agent", "environment: production", "more than the model token"],
    [
      "names its environment at run time",
      "environment: agent",
      "environment: ${{ inputs.e }}",
      "more than the model token",
    ],
    [
      "reviews PRs",
      "environment: agent",
      "environment: { name: review }",
      "more than the model token",
    ],
    ["can write", "contents: read", "checks: write", "has a write permission"],
    ["reads another secret", "secrets.CLAUDE_CODE_OAUTH_TOKEN", "secrets.TFVARS", "more secrets"],
    [
      "reads any secret",
      "secrets.CLAUDE_CODE_OAUTH_TOKEN",
      "secrets[inputs.run_id]",
      "more secrets",
    ],
  ])("GivenAWorkflowThat %s_WhenEditedAtAll_ThenItHolds", (_, from, to, why) => {
    const base = BASE.replace(from, to);
    expect(workflowChange(parseWorkflowYaml, EXECUTOR, base, base.replace(RUN, "run: ls"))).toEqual(
      [expect.stringContaining(why)],
    );
  });

  it("GivenAFileThatIsNewOrGone_WhenCompared_ThenItHolds", () => {
    expect(workflowChange(parseWorkflowYaml, EXECUTOR, null, BASE)).toEqual([
      expect.stringContaining("new"),
    ]);
    expect(workflowChange(parseWorkflowYaml, EXECUTOR, BASE, null)).toEqual([
      expect.stringContaining("deleted"),
    ]);
  });

  // The rule against this repo's own workflows: which files wait whatever the edit.
  it.each([
    ["claude-executor.yml", []],
    ["ci.yml", []],
    ["deploy.yml", ["holds an identity token"]],
    ["release.yml", ["holds an identity token"]],
    ["agent-run.yml", ["holds an identity token"]],
    ["review-dispatch.yml", ["holds an identity token"]],
    ["review-dispatch-run.yml", ["more than the model token"]],
    ["security-review.yml", ["more than the model token"]],
    ["dependabot-auto-merge.yml", ["write permission"]],
    ["terraform-apply.yml", ["more than the model token"]],
  ])("GivenThisRepos %s_WhenRead_ThenItIsJudgedAsExpected", (name, why) => {
    const text = readFileSync(
      new URL(`../../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    expect(workflowChange(parseWorkflowYaml, `.github/workflows/${name}`, text, text)).toEqual(
      why.map((w) => expect.stringContaining(w)),
    );
  });
});

describe("judgeWorkflows", () => {
  const PATH = EXECUTOR;
  const pr = { number: 7, headSha: "a".repeat(40), baseRef: "main" };
  const file = (path: string, previousPath: string | null = null) =>
    ({ path, previousPath }) as ChangedFile;
  const setup = (head: string | null = BASE.replace(RUN, "run: ls")) => ({
    readFile: vi.fn(async (_: string, __: string, ref: string) => (ref === "main" ? BASE : head)),
  });
  const judge = (
    host: ReturnType<typeof setup>,
    files: ChangedFile[],
    reviewed: (() => Promise<boolean>) | null = async () => true,
  ) =>
    judgeWorkflows(
      host,
      workflowChecks(
        reviewed && {
          passedOn: reviewed,
          reviewedFromMain: async () => true,
          reviewsOn: async () => null,
        },
      ),
      {
        projectId: "ai",
        repo: "acme/app",
        pr,
        files,
      },
    );

  it("GivenACleanEditAndBothReviews_WhenJudged_ThenItIsCleared", async () => {
    const reviewed = vi.fn(async () => true);
    expect(await judge(setup(), [file(PATH), file("src/a.ts")], reviewed)).toEqual({
      cleared: [PATH],
      notes: [],
    });
    expect(reviewed).toHaveBeenCalledWith("ai", "acme/app", pr);
  });

  it.each([
    ["no reviews", async () => false],
    ["unread reviews", () => Promise.reject(new Error("down"))],
    ["no review record at all", null],
  ])("GivenACleanEditWith %s_WhenJudged_ThenItHolds", async (_, reviewed) => {
    const v = await judge(setup(), [file(PATH)], reviewed);
    expect(v.cleared).toEqual([]);
    expect(v.notes).toEqual([expect.stringContaining("haven't passed on this commit")]);
  });

  it("GivenAnEditThatAddsAccess_WhenJudged_ThenItHoldsWithoutReadingTheReviews", async () => {
    const reviewed = vi.fn(async () => true);
    const v = await judge(
      setup(BASE.replace("contents: read", "contents: write")),
      [file(PATH)],
      reviewed,
    );
    expect(v).toEqual({ cleared: [], notes: [expect.stringContaining("write permission")] });
    expect(reviewed).not.toHaveBeenCalled();
  });

  it("GivenOtherFilesOrARename_WhenJudged_ThenNothingIsReadOrCleared", async () => {
    const host = setup();
    const files = [
      file(".github/CODEOWNERS"),
      file(".github/dependabot.yml"),
      file("template/.github/workflows/x.yml"),
      file(".github/workflows/sub/x.yml"),
      file(PATH, ".github/workflows/old.yml"),
    ];
    expect(await judge(host, files)).toEqual({ cleared: [], notes: [] });
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it("GivenAFailedReadOrTooManyFiles_WhenJudged_ThenTheyHold", async () => {
    const host = { readFile: vi.fn(() => Promise.reject(new Error("503"))) };
    const v = await judge(host, [file(PATH)]);
    expect(v).toEqual({ cleared: [], notes: [expect.stringContaining("couldn't be read")] });
    const many = Array.from({ length: MAX_WORKFLOWS + 1 }, (_, i) =>
      file(`.github/workflows/${i}.yml`),
    );
    const plain = BASE.slice(0, BASE.indexOf("  report:"));
    const some = await judge({ readFile: vi.fn(async () => plain) }, many);
    expect(some.cleared).toHaveLength(MAX_WORKFLOWS);
    expect(some.notes).toEqual(["1 more workflows weren't read"]);
  });
});
