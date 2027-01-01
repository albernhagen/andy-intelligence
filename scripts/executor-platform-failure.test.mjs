import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NO_PROMPT } from "./executor-procedure.mjs";
import { ROOT, WORKFLOW, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";

/**
 * AI-444 (ADR-0177): a failed report says when the executor, not the ticket, failed before the
 * agent ran (`platformFailure`), so the ticket tells Andy a restart won't help. The agent job's
 * report step runs as written under the runner's `bash -eo pipefail`, with the real report script.
 */

const STEP = "Build the run report";

function buildReport(env) {
  // Resolved: macOS's tmpdir is a symlink, and the report script runs only when its own path
  // equals argv[1].
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "report-step-")));
  mkdirSync(join(dir, "platform/scripts"), { recursive: true });
  // The script and what it imports; the workflow checks out the whole folder.
  for (const name of ["report", "web-search", "sandbox-rules"]) {
    const file = `scripts/executor-${name}.mjs`;
    cpSync(join(ROOT, file), join(dir, "platform", file));
  }
  const script = join(dir, "step.sh");
  const output = join(dir, "output");
  writeFileSync(script, stepScript(STEP));
  writeFileSync(output, "");
  const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      STEP: "build",
      ALREADY_CURRENT: "",
      INSTALL_DRIFT: "",
      EXECUTION_FILE: "",
      ...env,
    },
  });
  const line = readFileSync(output, "utf8")
    .split("\n")
    .find((l) => l.startsWith("{"));
  return { status: res.status, report: line ? JSON.parse(line) : null };
}

describe("executor report: platform failure (AI-444)", () => {
  it("GivenTheSandboxCheckFailed_WhenTheReportIsBuilt_ThenItIsAPlatformFailureWithTheReason", () => {
    const { status, report } = buildReport({
      OUTCOME: "skipped",
      REASON: "The sandbox check failed, so the agent did not run",
      PLATFORM_FAILURE: "true",
    });
    expect(status).toBe(0);
    expect(report).toMatchObject({
      status: "failed",
      summary: "The sandbox check failed, so the agent did not run",
      platformFailure: true,
    });
  });

  it("GivenTheAgentRanAndFailed_WhenTheReportIsBuilt_ThenItIsNotAPlatformFailure", () => {
    const { report } = buildReport({ OUTCOME: "failure", REASON: "", PLATFORM_FAILURE: "false" });
    expect(report.status).toBe("failed");
    expect(report).not.toHaveProperty("platformFailure");
  });

  it("GivenTheStep_WhenRead_ThenTheSandboxCheckOrASetupFailureCounts", () => {
    const flag = stepBlock(STEP).find((l) => l.trim().startsWith("PLATFORM_FAILURE:"));
    expect(flag).toContain("steps.sandbox_verify.outcome == 'failure'");
    expect(flag).toContain("steps.claude.outcome == 'skipped'");
  });

  it("GivenAnEmptyPrompt_WhenTheReportIsBuilt_ThenItIsAPlatformFailureThatSaysSo", () => {
    const { report } = buildReport({
      OUTCOME: "skipped",
      REASON: NO_PROMPT,
      PLATFORM_FAILURE: "true",
    });
    expect(report).toMatchObject({ status: "failed", summary: NO_PROMPT, platformFailure: true });
    // The control plane's `setup_failed` rule reads these words (failure-cause.ts).
    expect(NO_PROMPT).toContain("agent did not run");
    // In both jobs with an agent, the procedure step's own reason goes before the general one.
    const reasons = WORKFLOW.split("\n").filter((l) => l.trim().startsWith("REASON:"));
    expect(reasons).toHaveLength(2);
    for (const reason of reasons) {
      expect(reason).toContain(
        "steps.claude.outcome == 'skipped' && (steps.procedure.outputs.error || 'Executor setup failed before the agent ran')",
      );
    }
  });

  it("GivenNoContextOrNoCredential_WhenTheFallbackReportIsBuilt_ThenItIsAPlatformFailure", () => {
    const script = stepScript("Report to the control plane");
    expect(script).toMatch(/Executor could not start:[^\n]*\n\s*platform=true/);
    expect(script).toContain('if [ -n "$CREDENTIAL_ERROR" ]; then platform=true; fi');
    expect(script).toContain("(if $p then {platformFailure: true} else {} end)");
  });
});

/**
 * AI-1262: a workflow run cancelled by hand reports `cancelled` (the control plane ends the task
 * with no retry, Needs-you or platform fix); a job GitHub cancelled on its own still fails. Runs
 * the report step's script up to the POST, as written, and reads the body it would send.
 */
describe("executor report: a cancelled workflow run (AI-1262)", () => {
  const REPORT_STEP = "Report to the control plane";

  function reportBody(env) {
    const script = stepScript(REPORT_STEP);
    const upToPost = script.slice(0, script.indexOf('echo "Reporting status'));
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "report-job-")));
    const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", upToPost], {
      encoding: "utf8",
      env: {
        ...process.env,
        RUNNER_TEMP: dir,
        RUN_ID: "run-1",
        REPORT: "",
        CONTEXT_RESULT: "success",
        CONTEXT_ERROR: "",
        AGENT_RESULT: "success",
        CREDENTIAL_ERROR: "",
        PUBLISH_RESULT: "success",
        RUN_CANCELLED: "false",
        CHANGE_ERROR: "",
        PUBLISH_ERROR: "",
        BRANCH: "",
        PULL_REQUEST: "",
        TOOLING_FILES: "",
        HEAD_SHA: "",
        IMPROVE_PULL_REQUESTS: "",
        ...env,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    return JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  }

  it("GivenTheRunWasCancelledBeforeContext_WhenReported_ThenCancelledNotAPlatformFailure", () => {
    const body = reportBody({
      RUN_CANCELLED: "true",
      CONTEXT_RESULT: "cancelled",
      AGENT_RESULT: "skipped",
      PUBLISH_RESULT: "cancelled",
    });
    expect(body.status).toBe("cancelled");
    expect(body).not.toHaveProperty("platformFailure");
    expect(body).not.toHaveProperty("executorError");
  });

  it("GivenTheRunWasCancelledAfterTheAgentReported_WhenReported_ThenCancelledKeepingItsUsage", () => {
    const agent = JSON.stringify({
      status: "succeeded",
      summary: "done",
      tokensIn: 10,
      tokensOut: 2,
      costUsd: 0.1,
      output: { plan: "x" },
    });
    const body = reportBody({ RUN_CANCELLED: "true", REPORT: agent, PUBLISH_RESULT: "cancelled" });
    expect(body).toMatchObject({ status: "cancelled", tokensIn: 10, tokensOut: 2, costUsd: 0.1 });
    expect(body).not.toHaveProperty("output");
  });

  it("GivenOnlyThePublishJobWasCancelled_WhenReported_ThenItStillFails", () => {
    // A runner shutdown (AI-1252): the run itself wasn't cancelled, so the retry still runs.
    const agent = JSON.stringify({
      status: "succeeded",
      summary: "done",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
    });
    const body = reportBody({ REPORT: agent, PUBLISH_RESULT: "cancelled" });
    expect(body.status).toBe("failed");
    expect(body.executorError).toContain("The publish job cancelled");
  });

  it("GivenTheWorkflow_WhenRead_ThenTheCancelSignalIsAJobThatRunsOnlyOnACancelledRun", () => {
    expect(WORKFLOW).toMatch(/\n {2}run_cancelled:\n(?: {4}.*\n)*? {4}if: cancelled\(\)\n/);
    expect(WORKFLOW).toContain(
      "needs: [context, agent, preview, packages, publish, run_cancelled]",
    );
    expect(stepBlock(REPORT_STEP).join("\n")).toContain(
      "RUN_CANCELLED: ${{ needs.run_cancelled.result == 'success' }}",
    );
  });
});
