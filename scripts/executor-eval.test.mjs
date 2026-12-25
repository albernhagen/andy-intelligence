import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKFLOW, runContext, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";

/**
 * AI-700 (ADR-0245): an eval task's context carries `eval.baseSha`. The context step is run as
 * written (`runContext`) to check it is validated before it becomes an output; the expressions
 * that use it are checked as text, and the eval commit check is run on a scratch repo.
 */

const sha = (c) => c.repeat(40);
const build = (over = {}) => ({
  runId: "run1",
  step: "build",
  model: "sonnet",
  maxTurns: 50,
  prompt: "Do the ticket.",
  ticket: { projectId: "ai", key: "AI-3", title: "A story" },
  branch: "agent/AI-3/run1",
  sync: null,
  ...over,
});

describe("executor context step: eval tasks (AI-700)", () => {
  it("GivenAnEvalBuildRefineOrFix_WhenTheContextIsRead_ThenItsCommitIsTheEvalOutput", () => {
    for (const context of [
      build({ eval: { baseSha: sha("a") } }),
      build({ step: "refine", branch: null, eval: { baseSha: sha("a") } }),
      build({
        step: "fix",
        sync: { pullRequest: 4, headSha: sha("a") },
        eval: { baseSha: sha("a") },
      }),
    ]) {
      const r = runContext(context);
      expect(r.status, r.log).toBe(0);
      expect(r.value("eval_sha")).toBe(sha("a"));
    }
  });

  it("GivenAnOrdinaryRun_WhenTheContextIsRead_ThenTheEvalOutputIsEmpty", () => {
    for (const context of [build(), build({ eval: null })]) {
      const r = runContext(context);
      expect(r.status, r.log).toBe(0);
      expect(r.value("eval_sha")).toBe("");
    }
  });

  it("GivenABadEval_WhenTheContextIsRead_ThenTheRunStopsHere", () => {
    for (const context of [
      build({ eval: { baseSha: "main" } }),
      build({ eval: { baseSha: `${sha("a")}\nmain` } }),
      build({ eval: { baseSha: sha("A") } }),
      build({ eval: {} }),
      build({ step: "plan-epic", branch: null, eval: { baseSha: sha("a") } }),
      build({ eval: { baseSha: sha("a") }, baseBranch: "epic/AI-1" }),
      // A fix replays the PR head it names, nothing else.
      build({
        step: "fix",
        sync: { pullRequest: 4, headSha: sha("b") },
        eval: { baseSha: sha("a") },
      }),
    ]) {
      const r = runContext(context);
      expect(r.status, JSON.stringify(context.eval)).not.toBe(0);
      expect(r.value("error")).toContain("unexpected response shape");
      expect(r.value("eval_sha")).toBeUndefined();
    }
  });

  it("GivenTheWorkflow_WhenRead_ThenAnEvalTaskChecksOutItsCommitAndNeverPublishes", () => {
    const checkout = stepBlock("Check out the project").join("\n");
    expect(checkout).toContain("ref: ${{ needs.context.outputs.eval_sha || (");
    expect(checkout).toContain("needs.context.outputs.eval_sha != '') && '0' || '1'");
    const publish = WORKFLOW.split("\n  publish:\n")[1].split("\n    runs-on:")[0];
    expect(publish).toContain("always() && needs.context.outputs.eval_sha == '' && (");
    // AI-1091: every fix (an eval's too) compares install inputs at the merge base.
    expect(stepBlock("Guard the install (fix)").join("\n")).toContain(
      'main_sha=$(git merge-base "$main_sha" HEAD)',
    );
  });
});

const GIT_ENV = {
  ...cleanGitEnv(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();

/** A checkout at an old main commit (`onMain`) or a side branch's commit (`onSide`). */
function checkoutAt(where) {
  const root = mkdtempSync(join(tmpdir(), "eval-check-"));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "1\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const first = git(root, "rev-parse", "HEAD");
  if (where === "side") {
    git(root, "checkout", "-q", "-b", "side");
    writeFileSync(join(root, "b.txt"), "side\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "side");
    git(root, "checkout", "-q", "main");
  }
  writeFileSync(join(root, "a.txt"), "2\n");
  git(root, "commit", "-q", "-am", "two");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "checkout", "-q", where === "side" ? "side" : first);
  return root;
}

function runEvalCheck(cwd) {
  const res = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript("Check the eval commit (eval)")],
    { cwd, encoding: "utf8", env: { ...GIT_ENV, DEFAULT_BRANCH: "main" } },
  );
  return { status: res.status, log: res.stdout + res.stderr };
}

/**
 * Runs the procedure step with a `curl` that always fails (the procedures at PROCEDURE_SHA can't
 * be read) and a `node` stub that records the procedures directory it was given.
 */
function runProcedureStep(evalSha) {
  const dir = mkdtempSync(join(tmpdir(), "procedure-step-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "curl"), "#!/usr/bin/env bash\nexit 22\n");
  writeFileSync(join(bin, "node"), '#!/usr/bin/env bash\necho "node ran with $PROCEDURES_DIR"\n');
  chmodSync(join(bin, "curl"), 0o755);
  chmodSync(join(bin, "node"), 0o755);
  const res = spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-eo",
      "pipefail",
      "-c",
      stepScript("Load the step's procedure and result schema"),
    ],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        STEP: "build",
        PLATFORM_SHA: sha("a"),
        PROCEDURE_SHA: sha("b"),
        EVAL_SHA: evalSha,
      },
    },
  );
  return { status: res.status, log: res.stdout + res.stderr };
}

describe("executor agent job: procedures for an eval task (AI-883)", () => {
  it("GivenAnEvalTask_WhenItsProceduresCantBeRead_ThenTheStepFailsBeforeTheAgent", () => {
    const r = runProcedureStep(sha("c"));
    expect(r.status, r.log).not.toBe(0);
    expect(r.log).toContain("fails rather than score");
    expect(r.log).not.toContain("node ran");
  });

  it("GivenAnOrdinaryRun_WhenItsProceduresCantBeRead_ThenItWarnsAndUsesThePlatformCopy", () => {
    const r = runProcedureStep("");
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain("::warning");
    expect(r.log).toContain("/platform/platform/procedures\n");
  });
});

describe("executor agent job: eval commit check (AI-700)", () => {
  it("GivenAnOldDefaultBranchCommit_WhenChecked_ThenTheJobGoesOn", () => {
    const r = runEvalCheck(checkoutAt("main"));
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain("is on main");
  });

  it("GivenACommitOffTheDefaultBranch_WhenChecked_ThenNoInstallAndNoAgent", () => {
    const r = runEvalCheck(checkoutAt("side"));
    expect(r.status).not.toBe(0);
    expect(r.log).toContain("isn't on the default branch's history");
  });
});

describe("executor context step: review evals (AI-1136)", () => {
  const review = (over = {}) =>
    build({
      step: "review",
      branch: null,
      eval: { baseSha: sha("a"), reviewAgent: "adversarial-review" },
      ...over,
    });

  it("GivenAReviewEval_WhenTheContextIsRead_ThenItReadsItsAgentsProcedureReadOnly", () => {
    for (const agent of ["adversarial-review", "security-review"]) {
      const r = runContext(review({ eval: { baseSha: sha("a"), reviewAgent: agent } }));
      expect(r.status, r.log).toBe(0);
      expect(r.value("procedure")).toBe(agent);
      expect(r.value("read_only")).toBe("true");
      expect(r.value("eval_sha")).toBe(sha("a"));
    }
  });

  it("GivenAnyOtherRun_WhenTheContextIsRead_ThenItReadsItsStepsProcedure", () => {
    for (const context of [build(), build({ eval: { baseSha: sha("a") } })]) {
      const r = runContext(context);
      expect(r.status, r.log).toBe(0);
      expect(r.value("procedure")).toBe("build");
    }
  });

  it("GivenABadReviewEval_WhenTheContextIsRead_ThenTheRunStopsHere", () => {
    for (const context of [
      review({ eval: { baseSha: sha("a") } }),
      review({ eval: { baseSha: sha("a"), reviewAgent: "build" } }),
      review({ eval: { baseSha: sha("a"), reviewAgent: "../build" } }),
      review({ eval: { baseSha: sha("a"), reviewAgent: "design-review" } }),
      // Only a review eval names an agent.
      build({ eval: { baseSha: sha("a"), reviewAgent: "adversarial-review" } }),
      // A review copies no tests and has no judged criteria.
      review({
        eval: {
          baseSha: sha("a"),
          reviewAgent: "security-review",
          knownGoodSha: sha("b"),
          hiddenTests: ["a.test.ts"],
        },
      }),
      review({
        eval: { baseSha: sha("a"), reviewAgent: "security-review", criteria: ["x"] },
      }),
    ]) {
      const r = runContext(context);
      expect(r.status, JSON.stringify(context.eval)).not.toBe(0);
      expect(r.value("error")).toContain("unexpected response shape");
    }
  });

  it("GivenTheWorkflow_WhenRead_ThenTheProcedureStepLoadsTheNamedProcedure", () => {
    const block = stepBlock("Load the step's procedure and result schema").join("\n");
    expect(block).toContain("STEP: ${{ needs.context.outputs.procedure }}");
  });
});
