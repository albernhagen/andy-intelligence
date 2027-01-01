import { Buffer } from "node:buffer";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ROOT,
  WORKFLOW,
  gz,
  runContext,
  stepBlock,
  stepScript,
} from "./executor-workflow-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";

/**
 * AI-701 (ADR-0245): the eval graders in the executor. The context step and the hidden tests and
 * grade steps run as written; the judge's step is checked as text.
 */

const sha = (c) => c.repeat(40);
const build = (evalOver = {}, over = {}) => ({
  runId: "run1",
  step: "build",
  model: "sonnet",
  maxTurns: 50,
  prompt: "Do the ticket.",
  ticket: { projectId: "ai", key: "AI-3", title: "A story" },
  branch: "agent/AI-3/run1",
  sync: null,
  eval: { baseSha: sha("a"), ...evalOver },
  ...over,
});

describe("executor context step: eval graders (AI-701)", () => {
  it("GivenGraderInputs_WhenTheContextIsRead_ThenTheyAreOutputs", () => {
    const r = runContext(
      build({
        knownGoodSha: sha("b"),
        hiddenTests: ["src/a.test.ts", ".github/b.test.mjs"],
        criteria: ["The page shall load."],
        judgeModel: "claude-haiku-5-5",
      }),
    );
    expect(r.status, r.log).toBe(0);
    expect(r.value("eval_known_good")).toBe(sha("b"));
    expect(r.value("eval_hidden_tests")).toBe('["src/a.test.ts",".github/b.test.mjs"]');
    const criteria = gunzipSync(Buffer.from(r.value("eval_criteria_gz"), "base64")).toString();
    expect(JSON.parse(criteria)).toEqual(["The page shall load."]);
    expect(r.value("eval_judge_model")).toBe("claude-haiku-5-5");
  });

  it("GivenNoGraderInputs_WhenTheContextIsRead_ThenTheOutputsAreEmpty", () => {
    const r = runContext(build());
    expect(r.status, r.log).toBe(0);
    expect(r.value("eval_known_good")).toBe("");
    expect(r.value("eval_hidden_tests")).toBe("[]");
    expect(r.value("eval_criteria_gz")).toBe("");
    expect(r.value("eval_judge_model")).toBe("");
  });

  it("GivenBadGraderInputs_WhenTheContextIsRead_ThenTheRunStopsHere", () => {
    const good = { knownGoodSha: sha("b") };
    for (const context of [
      build({ ...good, hiddenTests: ["../x.test.ts"] }),
      build({ ...good, hiddenTests: [".git/hooks/pre-commit"] }),
      build({ ...good, hiddenTests: ["a/./b"] }),
      build({ ...good, hiddenTests: ["/abs"] }),
      build({ ...good, hiddenTests: ["a b"] }),
      build({ ...good, hiddenTests: Array(21).fill("a") }),
      build({ hiddenTests: ["a.test.ts"] }),
      build({ knownGoodSha: "main" }),
      build({ criteria: [1] }),
      build({ criteria: ["x".repeat(1001)] }),
      build({ judgeModel: "Haiku; rm -rf" }),
      build({ ...good, hiddenTests: ["a.test.ts"] }, { step: "refine", branch: null }),
      build({ criteria: ["x"] }, { step: "fix", sync: { pullRequest: 4, headSha: sha("a") } }),
    ]) {
      const r = runContext(context);
      expect(r.status, JSON.stringify(context.eval)).not.toBe(0);
      expect(r.value("error")).toContain("unexpected response shape");
    }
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

/** A workspace whose main has a known good test, a side commit, and the runner's pristine .git. */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "eval-grade-"));
  const ws = join(root, "ws");
  const temp = join(root, "temp");
  mkdirSync(ws);
  mkdirSync(join(temp, "platform"), { recursive: true });
  symlinkSync(join(ROOT, "scripts"), join(temp, "platform/scripts"));
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(ws, "a.txt"), "1\n");
  git(ws, "add", "-A");
  git(ws, "commit", "-q", "-m", "one");
  const base = git(ws, "rev-parse", "HEAD");
  mkdirSync(join(ws, "src"));
  writeFileSync(join(ws, "src/a.test.ts"), "known good test\n");
  git(ws, "add", "-A");
  git(ws, "commit", "-q", "-m", "fix");
  const good = git(ws, "rev-parse", "HEAD");
  git(ws, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(ws, "checkout", "-q", "-b", "side", base);
  writeFileSync(join(ws, "src-side.txt"), "x\n");
  git(ws, "add", "-A");
  git(ws, "commit", "-q", "-m", "side");
  const side = git(ws, "rev-parse", "HEAD");
  git(ws, "checkout", "-q", base);
  cpSync(join(ws, ".git"), join(temp, "pristine.git"), { recursive: true });
  return { ws, temp, good, side };
}

function runStep(name, cwd, env) {
  const output = join(mkdtempSync(join(tmpdir(), "eval-out-")), "output");
  writeFileSync(output, "");
  const res = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(name)],
    {
      cwd,
      encoding: "utf8",
      env: { ...GIT_ENV, PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
    },
  );
  const text = readFileSync(output, "utf8");
  const value = (key) => text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
  const multi = (key) => text.match(new RegExp(`^${key}<<(\\S+)\\n([\\s\\S]*?)\\n\\1$`, "m"))?.[2];
  return { status: res.status, log: res.stdout + res.stderr, value, multi };
}

const SUCCEEDED = JSON.stringify({ status: "succeeded", summary: "Done." });

describe("executor agent job: hidden tests (AI-701)", () => {
  const copy = (w, env) =>
    runStep("Copy the hidden tests (eval)", w.ws, {
      GITHUB_WORKSPACE: w.ws,
      RUNNER_TEMP: w.temp,
      STEP: "build",
      REPORT: SUCCEEDED,
      DEFAULT_BRANCH: "main",
      HIDDEN_TESTS: '["src/a.test.ts"]',
      ...env,
    });

  it("GivenAFinishedBuild_WhenCopied_ThenTheKnownGoodTestIsInTheWorkspaceAndChecksRun", () => {
    const w = workspace();
    const r = copy(w, { KNOWN_GOOD_SHA: w.good });
    expect(r.status, r.log).toBe(0);
    expect(readFileSync(join(w.ws, "src/a.test.ts"), "utf8")).toBe("known good test\n");
    expect(r.value("grade_checks")).toBe("true");
    expect(r.value("problem")).toBeUndefined();
  });

  it("GivenAKnownGoodCommitOffTheDefaultBranch_WhenCopied_ThenTheChecksFailWithTheReason", () => {
    const w = workspace();
    const r = copy(w, { KNOWN_GOOD_SHA: w.side, HIDDEN_TESTS: '["src-side.txt"]' });
    expect(r.status, r.log).toBe(0);
    expect(r.value("problem")).toContain("isn't on the default branch's history");
    expect(r.value("grade_checks")).toBeUndefined();
  });

  it("GivenNoHiddenTests_WhenCopied_ThenTheChecksStillRun", () => {
    const w = workspace();
    const r = copy(w, { KNOWN_GOOD_SHA: "", HIDDEN_TESTS: "[]" });
    expect(r.status, r.log).toBe(0);
    expect(r.value("grade_checks")).toBe("true");
  });

  it("GivenAFailedTaskOrAnUnfixedFix_WhenCopied_ThenNothingIsGraded", () => {
    const w = workspace();
    for (const env of [
      { REPORT: JSON.stringify({ status: "failed" }) },
      { STEP: "fix", AGENT_SYNCED: "" },
    ]) {
      const r = copy(w, { KNOWN_GOOD_SHA: w.good, ...env });
      expect(r.status, r.log).toBe(0);
      expect(r.value("grade_checks")).toBeUndefined();
    }
  });
});

describe("executor agent job: the grade (AI-701)", () => {
  const grade = (env) => {
    const dir = mkdtempSync(join(tmpdir(), "eval-grade-run-"));
    mkdirSync(join(dir, "platform"));
    symlinkSync(join(ROOT, "scripts"), join(dir, "platform/scripts"));
    const r = runStep("Grade the eval (eval)", dir, {
      RUNNER_TEMP: dir,
      REPORT: SUCCEEDED,
      CRITERIA_GZ: gz('["One","Two"]'),
      CHECKS_PROBLEM: "the checks did not run",
      ...env,
    });
    return { ...r, grade: () => JSON.parse(r.multi("report")).evalGrade };
  };
  const judgeLog = (criteria) => {
    const file = join(mkdtempSync(join(tmpdir(), "judge-log-")), "execution.json");
    writeFileSync(file, JSON.stringify([{ type: "result", structured_output: { criteria } }]));
    return file;
  };

  it("GivenPassedChecksAndTheJudgesMarks_WhenGraded_ThenTheReportCarriesBoth", () => {
    const r = grade({
      CHECKS_RAN: "true",
      CHECKS_PASSED: "true",
      JUDGED: "true",
      EXECUTION_FILE: judgeLog([
        { met: true, why: "a" },
        { met: false, why: "b" },
      ]),
    });
    expect(r.status, r.log).toBe(0);
    expect(r.grade()).toEqual({
      checks: { passed: true, failedCheck: null, problem: null },
      criteria: [
        { met: true, why: "a" },
        { met: false, why: "b" },
      ],
      problem: null,
    });
  });

  it("GivenFailedChecks_WhenGraded_ThenTheFirstCommandNotLoggedIsNamed", () => {
    expect(stepBlock("Grade the eval (eval)").join("\n")).toContain(
      "PROGRESS: /agent/eval-checks-progress",
    );
    const progress = join(mkdtempSync(join(tmpdir(), "progress-")), "p");
    writeFileSync(progress, "1\n");
    const r = grade({
      CHECKS_RAN: "true",
      CHECKS_PASSED: "",
      CHECKS_PROBLEM: "exit 1",
      CHECKS: '["pnpm lint","pnpm test","pnpm build"]',
      PROGRESS: progress,
    });
    expect(r.status, r.log).toBe(0);
    expect(r.grade().checks).toEqual({
      passed: false,
      failedCheck: "pnpm test",
      problem: "exit 1",
    });
    expect(r.grade().criteria).toBeNull();
  });

  it("GivenAHiddenTestsProblem_WhenGraded_ThenTheChecksFailWithIt", () => {
    const r = grade({ TESTS_PROBLEM: "Couldn't copy the hidden tests: x" });
    expect(r.status, r.log).toBe(0);
    expect(r.grade().checks).toEqual({
      passed: false,
      failedCheck: null,
      problem: "Couldn't copy the hidden tests: x",
    });
  });

  it("GivenAJudgeWithoutMarks_WhenGraded_ThenTheProblemSaysSo", () => {
    const r = grade({ JUDGED: "true", EXECUTION_FILE: judgeLog([{ met: true }]) });
    expect(r.status, r.log).toBe(0);
    expect(r.grade()).toEqual({
      checks: null,
      criteria: null,
      problem: "The judge gave no usable marks: the judge marked 1 of 2 criteria",
    });
  });
});

describe("executor agent job: the judge's criteria (AI-1528)", () => {
  it("GivenACriterionWithAnAuthorizationHeader_WhenTheJudgeIsPrepared_ThenItReadsItWhole", () => {
    const criterion = "The API shall accept Authorization: Bearer abc.def-123";
    const context = runContext(build({ criteria: [criterion] }));
    expect(context.text).not.toContain("Bearer");
    const dir = mkdtempSync(join(tmpdir(), "judge-step-"));
    mkdirSync(join(dir, "platform"));
    symlinkSync(join(ROOT, "scripts"), join(dir, "platform/scripts"));
    const r = runStep("Prepare the judge (eval)", dir, {
      RUNNER_TEMP: dir,
      GITHUB_WORKSPACE: dir,
      STEP: "build",
      REPORT: SUCCEEDED,
      CRITERIA_GZ: context.value("eval_criteria_gz"),
      PATCH_FILE: "",
      PROCEDURES_DIR: join(ROOT, "platform/procedures"),
    });
    expect(r.status, r.log).toBe(0);
    expect(r.multi("prompt")).toContain(`1. ${criterion}`);
    expect(r.value("ready")).toBe("true");
  });
});

describe("executor workflow: eval graders as written (AI-701)", () => {
  it("GivenTheJudgeStep_WhenRead_ThenItHasNoToolsAndTheCasesModel", () => {
    const judge = stepBlock("Judge the criteria (eval)").join("\n");
    expect(judge).toContain("--model ${{ needs.context.outputs.eval_judge_model }}");
    expect(judge).toContain("--max-turns 2");
    expect(judge).toContain(
      '--disallowedTools "Read,Glob,Grep,Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task"',
    );
    expect(judge).toContain("settings: '{\"disableAllHooks\": true}'");
    expect(stepScript("Prepare the judge (eval)")).toContain("git clean -q -ffdx");
  });

  it("GivenTheAgentJob_WhenRead_ThenTheGradedReportWinsAndBuildsGetRoomForTheChecks", () => {
    expect(WORKFLOW).toContain(
      "report: ${{ steps.scorer_grades.outputs.report || steps.eval_grade.outputs.report || steps.settle.outputs.report || steps.report.outputs.report }}",
    );
    expect(WORKFLOW).toContain("(needs.context.outputs.eval_sha != '' && 95 || 75)");
    expect(stepBlock("Prepare the checks (sync)").join("\n")).toContain(
      "steps.eval_tests.outputs.grade_checks == 'true'",
    );
  });
});
