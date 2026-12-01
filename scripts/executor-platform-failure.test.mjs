import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";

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
  cpSync(
    join(ROOT, "scripts/executor-report.mjs"),
    join(dir, "platform/scripts/executor-report.mjs"),
  );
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

  it("GivenTheStep_WhenRead_ThenOnlyTheSandboxCheckOrASetupFailureCountsNotThePlansPackages", () => {
    const flag = stepBlock(STEP).find((l) => l.trim().startsWith("PLATFORM_FAILURE:"));
    expect(flag).toContain("steps.sandbox_verify.outcome == 'failure'");
    expect(flag).toContain(
      "steps.deps_apply.outcome != 'failure' && steps.claude.outcome == 'skipped'",
    );
  });

  it("GivenNoContextOrNoCredential_WhenTheFallbackReportIsBuilt_ThenItIsAPlatformFailure", () => {
    const script = stepScript("Report to the control plane");
    expect(script).toMatch(/Executor could not start:[^\n]*\n\s*platform=true/);
    expect(script).toContain('if [ -n "$CREDENTIAL_ERROR" ]; then platform=true; fi');
    expect(script).toContain("(if $p then {platformFailure: true} else {} end)");
  });
});
