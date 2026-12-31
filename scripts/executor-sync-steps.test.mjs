import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INSTALL_INPUT_GLOBS, installDrift } from "./executor-publish.mjs";

/**
 * AI-72 (ADR-0083): the sync steps of `.github/workflows/claude-executor.yml`, run as written
 * (their `run:` scripts, under the runner's `bash -eo pipefail`) against a temporary repo. The
 * dependency install runs outside the sandbox, so a sync must never reach it with install inputs
 * (manifests, lockfile, .npmrc) a PR changed: the merge step reports them, the mode step then
 * skips the install and the agent, and the install step runs only in edit mode.
 */

// Git hooks set GIT_DIR and the like for the outer repo; never let a git call here reach it.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = readFileSync(join(ROOT, ".github/workflows/claude-executor.yml"), "utf8");
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

/** A step's block (from its `- name:` line to the next step) in the workflow. */
function stepBlock(name) {
  const lines = WORKFLOW.split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step "${name}"`);
  const indent = lines[start].indexOf("-");
  let end = start + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (l.trim() !== "" && l.search(/\S/) <= indent) break;
    end++;
  }
  return lines.slice(start, end);
}

/** The step's `run: |` script, dedented. */
function stepScript(name) {
  const block = stepBlock(name);
  const at = block.findIndex((l) => /^\s*run: \|\s*$/.test(l));
  const indent = block[at].search(/\S/);
  const body = [];
  for (const l of block.slice(at + 1)) {
    if (l.trim() !== "" && l.search(/\S/) <= indent) break;
    body.push(l);
  }
  const pad = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(pad)).join("\n");
}

/** Runs a step script like the runner (`bash --noprofile --norc -eo pipefail`); its outputs. */
function runStep(name, cwd, env) {
  const dir = mkdtempSync(join(tmpdir(), "sync-step-"));
  const script = join(dir, "step.sh");
  const output = join(dir, "output");
  writeFileSync(script, stepScript(name));
  writeFileSync(output, "");
  const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, GITHUB_OUTPUT: output, ...env },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { status: res.status, stdout: res.stdout + res.stderr, outputs, outputFile: output };
}

const sh = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** A checkout like the agent job's: the PR head detached, origin/main fetched. */
function checkout(prFiles, mainFiles = { "b.txt": "main\n" }) {
  const root = mkdtempSync(join(tmpdir(), "sync-checkout-"));
  sh(root, "init", "-q", "-b", "main");
  write(root, "package.json", '{"name":"app"}\n');
  write(root, "a.txt", "one\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "base");
  sh(root, "checkout", "-q", "-b", "pr");
  for (const [path, text] of Object.entries(prFiles)) write(root, path, text);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "pr");
  const head = sh(root, "rev-parse", "HEAD");
  sh(root, "checkout", "-q", "main");
  for (const [path, text] of Object.entries(mainFiles)) write(root, path, text);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "main moved");
  sh(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  sh(root, "checkout", "-q", "--detach", head);
  const temp = mkdtempSync(join(tmpdir(), "sync-runner-"));
  // A copy, as the runner has one: a symlink would hide the script's own path from it.
  cpSync(join(ROOT, "scripts"), join(temp, "platform", "scripts"), { recursive: true });
  return { root, head, env: { DEFAULT_BRANCH: "main", HEAD_SHA: head, RUNNER_TEMP: temp } };
}

describe("sync steps of the executor workflow", () => {
  it("GivenAPrThatChangesTheManifestAndNpmrc_WhenMerged_ThenTheDriftIsReportedAndNothingInstallsOrRuns", () => {
    const c = checkout({ "package.json": '{"name":"app","scripts":{"x":"y"}}\n', ".npmrc": "r\n" });
    const merge = runStep("Merge the default branch (sync)", c.root, c.env);
    expect(merge.status).toBe(0);
    expect(JSON.parse(merge.outputs.install_drift)).toEqual([".npmrc", "package.json"]);
    const mode = runStep("Decide the agent's mode", c.root, {
      STEP: "sync",
      INSTALL_DRIFT: merge.outputs.install_drift,
    });
    expect(mode.outputs).toEqual({ edits: "false", sandboxed: "false", skip_agent: "true" });
  });

  it("GivenAPrThatChangesOnlyCode_WhenMerged_ThenTheAgentRunsInEditMode", () => {
    const c = checkout({ "src/x.ts": "export const x = 1;\n" });
    const merge = runStep("Merge the default branch (sync)", c.root, c.env);
    expect(merge.status).toBe(0);
    expect(merge.outputs.install_drift).toBeUndefined();
    expect(merge.outputs.merge_tree).toMatch(/^[0-9a-f]{40}$/);
    const mode = runStep("Decide the agent's mode", c.root, { STEP: "sync", INSTALL_DRIFT: "" });
    expect(mode.outputs).toEqual({ edits: "true", sandboxed: "true", skip_agent: "false" });
  });

  it("GivenAPrHeadThatAlreadyHasMain_WhenMerged_ThenAlreadyCurrentAndNoAgent", () => {
    const c = checkout({ "src/x.ts": "1\n" });
    sh(c.root, "merge", "-q", "--no-edit", "origin/main");
    const head = sh(c.root, "rev-parse", "HEAD");
    const merge = runStep("Merge the default branch (sync)", c.root, { ...c.env, HEAD_SHA: head });
    expect(merge.outputs.already_current).toBe("true");
    const mode = runStep("Decide the agent's mode", c.root, {
      STEP: "sync",
      ALREADY_CURRENT: "true",
    });
    expect(mode.outputs).toEqual({ edits: "false", sandboxed: "false", skip_agent: "true" });
  });

  it("GivenTheAgentSaysSynced_WhenTheExecutorsChecksDidntPass_ThenNoPublishAndTheOutcomeIsChecksFailed", () => {
    const report = JSON.stringify({
      status: "succeeded",
      output: { outcome: "synced", summary: "s", conflictFiles: [], reason: "", verification: [] },
    });
    const failed = runStep("Settle the sync result (sync)", tmpdir(), {
      REPORT: report,
      AGENT_SYNCED: "true",
      CHECKS_PASSED: "",
      CHECKS_PROBLEM: "the checks didn't all pass",
    });
    expect(failed.outputs.sync_publish).toBeUndefined();
    const settled = /report<<\S+\n(.*)\n/.exec(readFileSync(failed.outputFile, "utf8"))[1];
    expect(JSON.parse(settled).output).toMatchObject({
      outcome: "checks_failed",
      reason: expect.stringContaining("the checks didn't all pass"),
    });

    const passed = runStep("Settle the sync result (sync)", tmpdir(), {
      REPORT: report,
      AGENT_SYNCED: "true",
      CHECKS_PASSED: "true",
    });
    expect(passed.outputs.sync_publish).toBe("true");
  });

  // Fix runs (AI-443, ADR-0178) share the sync steps: the same install rule, checks and settle.
  it("GivenAFixOnAPrThatChangesTheLockfile_WhenGuarded_ThenTheDriftIsReportedAndNothingInstallsOrRuns", () => {
    const c = checkout({ "pnpm-lock.yaml": "lockfileVersion: 9\n", "src/x.ts": "1\n" });
    const guard = runStep("Guard the install (fix)", c.root, c.env);
    expect(guard.status).toBe(0);
    expect(JSON.parse(guard.outputs.install_drift)).toEqual(["pnpm-lock.yaml"]);
    const mode = runStep("Decide the agent's mode", c.root, {
      STEP: "fix",
      INSTALL_DRIFT: guard.outputs.install_drift,
    });
    expect(mode.outputs).toEqual({ edits: "false", sandboxed: "false", skip_agent: "true" });
  });

  it("GivenAFixOnAPrThatChangesOnlyCode_WhenGuarded_ThenTheAgentRunsInEditMode", () => {
    const c = checkout({ "src/x.ts": "export const x = 1;\n" });
    const guard = runStep("Guard the install (fix)", c.root, c.env);
    expect(guard.status).toBe(0);
    expect(guard.outputs.install_drift).toBeUndefined();
    const mode = runStep("Decide the agent's mode", c.root, { STEP: "fix", INSTALL_DRIFT: "" });
    expect(mode.outputs).toEqual({ edits: "true", sandboxed: "true", skip_agent: "false" });
  });

  // AI-1091: main's own dependency bump since the PR left it isn't the PR's change.
  it("GivenMainChangedTheLockfileAfterThePrLeft_WhenAFixIsGuarded_ThenThereIsNoDriftAndTheAgentRuns", () => {
    const c = checkout(
      { "src/x.ts": "export const x = 1;\n" },
      { "pnpm-lock.yaml": "lockfileVersion: 9\n", "package.json": '{"name":"app","v":2}\n' },
    );
    const guard = runStep("Guard the install (fix)", c.root, c.env);
    expect(guard.status).toBe(0);
    expect(guard.outputs.install_drift).toBeUndefined();
  });

  it("GivenAFixCheckoutThatIsNotThePrHead_WhenGuarded_ThenTheStepFails", () => {
    const c = checkout({ "src/x.ts": "1\n" });
    const guard = runStep("Guard the install (fix)", c.root, {
      ...c.env,
      HEAD_SHA: "0".repeat(40),
    });
    expect(guard.status).toBe(1);
    expect(guard.stdout).toContain("isn't the PR head");
  });

  // AI-831 (ADR-0293): a fix run that only answered review findings publishes its answers only.
  it("GivenTheAgentSaysAnswered_WhenSettled_ThenOnlyAnswersWithNoChangeAndNoFixClaimPublish", () => {
    const report = (replies) =>
      JSON.stringify({
        status: "succeeded",
        output: { outcome: "answered", summary: "s", reason: "", verification: [], replies },
      });
    const answer = { finding: "f", answer: "not_a_problem", evidence: "e" };
    const settle = (replies, hasChange) =>
      runStep("Settle the sync result (sync)", tmpdir(), {
        STEP: "fix",
        REPORT: report(replies),
        HAS_CHANGE: hasChange,
      });
    const settled = (run) =>
      JSON.parse(/report<<\S+\n(.*)\n/.exec(readFileSync(run.outputFile, "utf8"))[1]).output;

    const ok = settle([answer], "false");
    expect(ok.outputs.fix_answer).toBe("true");
    expect(ok.outputs.sync_publish).toBeUndefined();
    expect(settled(ok).outcome).toBe("answered");

    for (const [replies, hasChange] of [
      [[answer], "true"],
      [[answer, { ...answer, answer: "fixed" }], "false"],
      [[], "false"],
    ]) {
      const run = settle(replies, hasChange);
      expect(run.outputs.fix_answer).toBeUndefined();
      expect(settled(run).outcome).toBe("not_fixed");
    }
  });

  it("GivenTheAgentSaysFixed_WhenSettled_ThenOnlyAChangeWhoseChecksPassedPublishes", () => {
    const report = JSON.stringify({
      status: "succeeded",
      output: { outcome: "fixed", summary: "s", reason: "", verification: [] },
    });
    const settle = (env) =>
      runStep("Settle the sync result (sync)", tmpdir(), {
        STEP: "fix",
        REPORT: report,
        AGENT_SYNCED: "true",
        CHECKS_PROBLEM: "the checks didn't all pass",
        ...env,
      });
    const settled = (run) =>
      JSON.parse(/report<<\S+\n(.*)\n/.exec(readFileSync(run.outputFile, "utf8"))[1]).output;

    const passed = settle({ HAS_CHANGE: "true", CHECKS_PASSED: "true" });
    expect(passed.outputs.sync_publish).toBe("true");
    expect(settled(passed).outcome).toBe("fixed");

    const failed = settle({
      HAS_CHANGE: "true",
      CHECKS_PASSED: "",
      RUN_ID: "run7",
      ACTIONS_RUN_URL: "https://github.com/o/r/actions/runs/42",
    });
    expect(failed.outputs.sync_publish).toBeUndefined();
    expect(settled(failed)).toMatchObject({
      outcome: "not_fixed",
      reason: expect.stringContaining("the checks didn't all pass"),
    });
    // AI-1355: the agent's work isn't lost; the reason says where its patch is kept.
    expect(settled(failed).reason).toContain(
      "The agent's change is kept as the change-run7 artifact of https://github.com/o/r/actions/runs/42",
    );

    const empty = settle({ HAS_CHANGE: "", CHECKS_PASSED: "true" });
    expect(empty.outputs.sync_publish).toBeUndefined();
    expect(settled(empty)).toMatchObject({
      outcome: "not_fixed",
      reason: expect.stringContaining("changed no file"),
    });
  });

  it("GivenTheWorkflow_WhenRead_ThenAFixPublishesOnlyThroughThePublishJobAndTheReportGetsItsBranch", () => {
    const publish = stepBlock("Publish the fix (fix)").join("\n");
    expect(publish).toContain("if: needs.context.outputs.step == 'fix'");
    expect(publish).toContain('executor-publish.mjs" fix');
    expect(WORKFLOW).toContain(
      "(needs.context.outputs.step == 'fix' && needs.agent.outputs.sync_publish == 'true' && needs.agent.outputs.change_error == '' && needs.agent.outputs.has_change == 'true')",
    );
    expect(WORKFLOW).toContain(
      "branch: ${{ steps.push.outputs.branch || steps.sync.outputs.branch || steps.fix.outputs.branch }}",
    );
    expect(WORKFLOW).toContain("build | sync | fix | improve) read_only=false ;;");
  });

  it("GivenTheChecksStep_WhenRead_ThenItRunsInTheSandboxWithTheScrubAndOnlyAfterTheAgentSynced", () => {
    const block = stepBlock("Run the checks (sync)").join("\n");
    expect(block).toContain('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1"');
    expect(block).toContain("--model haiku");
    const prep = stepBlock("Prepare the checks (sync)").join("\n");
    expect(prep).toContain("steps.report.outputs.agent_synced == 'true'");
  });

  it("GivenTheCheckRunPrompts_WhenRead_ThenTheyAskForNothingTheModelCouldAppendToTheCommand", () => {
    // AI-1393: "reply with its exit code" led Haiku to run `<command>; echo "exit code: $?"`,
    // which the exact-command match rejects. The verify step reads the result from the log.
    for (const name of ["Run the checks (sync)", "Check the sandbox (build)"]) {
      const block = stepBlock(name).join("\n");
      expect(block, name).not.toContain("exit code");
      expect(block, name).toContain("Add nothing before or after it");
    }
  });

  it("GivenTheSandboxCheck_WhenItRuns_ThenTheScriptedModelAnswersWithNoCredential (ADR-0703)", () => {
    // AI-1429: a hosted model refused the check's command; the test bed's scripted model can't.
    const start = stepBlock("Start the scripted model (build)").join("\n");
    expect(start).toContain('node "$RUNNER_TEMP/platform/scripts/sandbox-lab/stub-model.mjs"');
    expect(start).toContain("STUB_PORT=47615");
    expect(start).toContain("scripted model didn't start, so the agent did not run");
    const check = stepBlock("Check the sandbox (build)").join("\n");
    expect(check).toContain("ANTHROPIC_BASE_URL: http://127.0.0.1:47615");
    expect(check).toContain("anthropic_api_key: scripted-model");
    expect(check).toContain("steps.scripted_model.outcome == 'success'");
    expect(check).not.toMatch(/secrets\.|claude_code_oauth_token|--max-budget-usd/);
    const verify = stepBlock("Verify the sandbox check (build)").join("\n");
    expect(verify).toContain('kill "$(cat "$RUNNER_TEMP/stub-model.pid" 2>/dev/null)"');
    const report = stepBlock("Build the run report").join("\n");
    expect(report).toContain("scripted model did not start, so the agent did not run");
  });

  it("GivenTheSandboxCheckPrompt_WhenRead_ThenItSaysWhoRunsTheCommandAndWhyItIsSafe", () => {
    // AI-1427: Haiku refused the bare command ("I won't ...") because it reads /proc/1/cmdline
    // and lists env names, which look like probing. The prompt now says it is the platform's own
    // fixed CI self-check, run in a throwaway runner, so the model has no reason to refuse.
    const block = stepBlock("Check the sandbox (build)").join("\n");
    expect(block).toContain("automated self-test of this CI runner's sandbox");
    expect(block).toContain("fixed by the platform");
    expect(block).toContain("only variable names");
  });

  it("GivenTheChecksScriptInTmpAgent_WhenTheCheckRunStarts_ThenTmpAgentIsAWorkingDirectoryWithNoAgentSettings", () => {
    // AI-1380: blockReadsOutsideWorkingDirectories refused `bash /tmp/agent/sync-checks.sh`.
    const block = stepBlock("Run the checks (sync)").join("\n");
    expect(block).toMatch(/claude_args: \|\n\s+--add-dir \/tmp\/agent\n/);
    const prep = stepBlock("Prepare the checks (sync)").join("\n");
    expect(prep).toContain("script=/tmp/agent/sync-checks.sh");
    expect(prep).toContain(
      "rm -rf /tmp/agent/.claude /tmp/agent/CLAUDE.md /tmp/agent/CLAUDE.local.md",
    );
  });

  it("GivenAnIntegrateTask_WhenItsModeIsDecided_ThenItRunsSandboxedWithoutEditing", () => {
    const c = checkout({ "src/x.ts": "1\n" });
    const mode = runStep("Decide the agent's mode", c.root, { STEP: "integrate" });
    expect(mode.outputs).toEqual({ edits: "false", sandboxed: "true", skip_agent: "false" });
  });

  it("GivenTheWorkflow_WhenRead_ThenEveryStepThatInstallsOrRunsProjectCodeIsGatedOnSandboxMode", () => {
    for (const name of [
      "Prepare the sandbox (build)",
      "Check the sandbox (build)",
      "Set up pnpm (build)",
      "Set up Node (build)",
      "Install dependencies (build)",
    ]) {
      const cond = stepBlock(name).find((l) => l.trim().startsWith("if:"));
      // AI-1307: sandboxed is edits plus the integrator, which edits nothing.
      expect(cond, name).toContain("steps.mode.outputs.sandboxed == 'true'");
    }
  });

  it("GivenPaths_WhenCheckedForInstallInputs_ThenManifestsLockfilesAndConfigMatchAnywhere", () => {
    expect(
      installDrift([
        "package.json",
        "apps/web/package.json",
        "pnpm-lock.yaml",
        ".npmrc",
        "packages/x/.npmrc",
        "pnpm-workspace.yaml",
        ".nvmrc",
        "src/index.ts",
        "docs/package.json.md",
      ]),
    ).toEqual([
      ".npmrc",
      ".nvmrc",
      "apps/web/package.json",
      "package.json",
      "packages/x/.npmrc",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(INSTALL_INPUT_GLOBS).toContain("**/.pnpmfile.cjs");
  });
});
