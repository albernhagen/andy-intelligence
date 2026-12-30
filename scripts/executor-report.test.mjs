import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_DENIED_EDITS,
  MAX_OUTPUT_BYTES,
  MAX_SUMMARY,
  MAX_SUMMARY_WITH_OUTPUT,
  PROBLEM_FILE,
  buildReport,
  finishedOverTurnCap,
  ranModel,
  readMessages,
  reasonWithCause,
  truncate,
} from "./executor-report.mjs";

const resultMessage = (extra = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Refined the ticket.",
  total_cost_usd: 0.42,
  num_turns: 7,
  duration_ms: 65000,
  usage: {
    input_tokens: 100,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 50,
    output_tokens: 200,
  },
  ...extra,
});
const messages = (extra) => [{ type: "system" }, { type: "assistant" }, resultMessage(extra)];

describe("buildReport", () => {
  it("GivenRateLimitEvents_WhenBuilt_ThenTheLastOnesWindowsAreForwarded", () => {
    const unifiedWindows = { five_hour: { utilization: 0.4, resetsAt: 1800000000 } };
    const report = buildReport({
      outcome: "success",
      messages: [
        { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {} } },
        { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows } },
        resultMessage(),
      ],
    });
    expect(report.rateLimits.unifiedWindows).toEqual(unifiedWindows);
    expect(report.rateLimits.status).toBeUndefined();
  });

  it("GivenNoRateLimitEvent_WhenBuilt_ThenTheFieldIsAbsent", () => {
    expect(buildReport({ outcome: "success", messages: messages() })).not.toHaveProperty(
      "rateLimits",
    );
  });

  it("GivenSuccessWithUsage_WhenBuilt_ThenSucceededWithTokensAndCost", () => {
    expect(buildReport({ outcome: "success", messages: messages() })).toEqual({
      status: "succeeded",
      summary: "Refined the ticket.",
      tokensIn: 1150,
      tokensOut: 200,
      costUsd: 0.42,
      usage: {
        inputTokens: 100,
        outputTokens: 200,
        cacheReadTokens: 1000,
        cacheWriteTokens: 50,
        turns: 7,
        wallMs: 65000,
      },
    });
  });

  it("GivenAResultWithoutUsage_WhenBuilt_ThenTheUsageFieldIsAbsent", () => {
    expect(
      buildReport({ outcome: "success", messages: messages({ usage: undefined }) }),
    ).not.toHaveProperty("usage");
  });

  it("GivenPartialUsage_WhenBuilt_ThenCacheDefaultsToZeroAndMissingCountsAreNull", () => {
    const report = buildReport({
      outcome: "success",
      messages: messages({
        usage: { input_tokens: 5, output_tokens: 6 },
        num_turns: undefined,
        duration_ms: undefined,
      }),
    });
    expect(report.usage).toEqual({
      inputTokens: 5,
      outputTokens: 6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turns: null,
      wallMs: null,
    });
  });

  it("GivenFailureOutcome_WhenBuilt_ThenFailedButKeepsUsage", () => {
    const report = buildReport({
      outcome: "failure",
      messages: messages({ subtype: "error_max_turns", is_error: true, result: undefined }),
    });
    expect(report.status).toBe("failed");
    expect(report.summary).toBe("Agent stopped: max turns reached after 7 turns.");
    expect(report.tokensIn).toBe(1150);
  });

  it("GivenSuccessOutcomeButErrorResult_WhenBuilt_ThenFailed", () => {
    expect(buildReport({ outcome: "success", messages: messages({ is_error: true }) }).status).toBe(
      "failed",
    );
  });

  it("GivenMissingExecutionFile_WhenBuilt_ThenFailedWithNulls", () => {
    const report = buildReport({
      outcome: "success",
      messages: readMessages("/nonexistent/execution.json"),
    });
    expect(report).toEqual({
      status: "failed",
      summary: "Agent step success; no result in the execution file",
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
    });
  });

  it("GivenGarbledExecutionFile_WhenRead_ThenNull", () => {
    const dir = mkdtempSync(join(tmpdir(), "executor-report-"));
    const path = join(dir, "execution.json");
    writeFileSync(path, "{not json");
    expect(readMessages(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ type: "result" }));
    expect(readMessages(path)).toBeNull();
  });

  it("GivenReasonAndNoRun_WhenBuilt_ThenReasonIsSummary", () => {
    const report = buildReport({ outcome: "skipped", messages: null, reason: "setup failed" });
    expect(report).toMatchObject({ status: "failed", summary: "setup failed", tokensIn: null });
  });

  it("GivenLongResult_WhenBuilt_ThenSummaryTruncated", () => {
    const report = buildReport({
      outcome: "success",
      messages: messages({ result: "x".repeat(MAX_SUMMARY + 500) }),
    });
    expect(report.summary).toHaveLength(MAX_SUMMARY);
    expect(report.summary.endsWith("…")).toBe(true);
  });

  it("GivenAStructuredOutput_WhenBuilt_ThenItIsSentAsOutputWithAShortSummary", () => {
    const output = { summary: "s", questions: [{ text: "q?" }] };
    const report = buildReport({
      outcome: "success",
      messages: [resultMessage({ result: "x".repeat(10_000), structured_output: output })],
    });
    expect(report.output).toEqual(output);
    expect(report.summary).toHaveLength(MAX_SUMMARY_WITH_OUTPUT);
  });

  it("GivenAnOversizedStructuredOutput_WhenBuilt_ThenTheOutputIsDropped", () => {
    const output = { summary: "x".repeat(MAX_OUTPUT_BYTES + 1), questions: [] };
    const report = buildReport({
      outcome: "success",
      messages: [resultMessage({ structured_output: output })],
    });
    expect(report).not.toHaveProperty("output");
    expect(report.status).toBe("succeeded");
  });

  it("GivenAFailedRunWithAStructuredOutput_WhenBuilt_ThenNoOutputIsSent", () => {
    const report = buildReport({
      outcome: "failure",
      messages: [resultMessage({ structured_output: { summary: "s", questions: [] } })],
    });
    expect(report).not.toHaveProperty("output");
  });

  it("GivenASuccessOneTurnOverTheCap_WhenBuilt_ThenSucceededWithItsOutput", () => {
    const output = { outcome: "fixed", summary: "Fixed all three findings.", verification: [] };
    const report = buildReport({
      outcome: "failure",
      maxTurns: 80,
      messages: [resultMessage({ num_turns: 81, structured_output: output })],
    });
    expect(report.status).toBe("succeeded");
    expect(report.output).toEqual(output);
    expect(report.summary).toBe("Refined the ticket.");
  });

  it.each([
    ["the step was cancelled", { outcome: "cancelled" }],
    ["no cap is known", { maxTurns: Number.NaN }],
    ["the turns are within the cap", { result: { num_turns: 80 } }],
    ["the result is an error", { result: { is_error: true } }],
    ["the result has no is_error flag", { result: { is_error: undefined } }],
    ["the result is not a success", { result: { subtype: "error_during_execution" } }],
    ["there is no structured output", { result: { structured_output: undefined } }],
  ])("GivenAnOverCapResultWhere %s_WhenBuilt_ThenFailed", (_, change) => {
    const result = resultMessage({
      num_turns: 81,
      structured_output: { outcome: "fixed" },
      ...change.result,
    });
    const args = { outcome: "failure", maxTurns: 80, ...change, result };
    expect(finishedOverTurnCap(args)).toBe(false);
    const report = buildReport({ ...args, messages: [result] });
    expect(report.status).toBe("failed");
    expect(report).not.toHaveProperty("output");
  });

  it("GivenAFailedOverCapRun_WhenBuilt_ThenTheSummaryNamesTheTurnCapFirst", () => {
    const report = buildReport({
      outcome: "failure",
      maxTurns: 80,
      messages: [resultMessage({ num_turns: 81, result: "Fixed it." })],
    });
    expect(report.status).toBe("failed");
    expect(report.summary).toBe(
      "Agent stopped: max turns reached after 81 turns (cap 80).\n\nFixed it.",
    );
  });

  it("GivenRefusedEdits_WhenBuilt_ThenTheirCheckoutPathsAreSentOnceEach", () => {
    const denial = (tool_name, tool_input) => ({ tool_name, tool_use_id: "t", tool_input });
    const report = buildReport({
      outcome: "success",
      workspace: "/w/repo",
      messages: messages({
        permission_denials: [
          denial("Edit", { file_path: "/w/repo/AGENTS.md" }),
          denial("Write", { file_path: "/w/repo/AGENTS.md" }),
          denial("MultiEdit", { file_path: "docs/x.md" }),
          denial("NotebookEdit", { notebook_path: "/w/repo/n.ipynb" }),
          denial("Read", { file_path: "/w/repo/.env" }),
          denial("Bash", { command: "cat AGENTS.md" }),
          denial("Edit", { file_path: "/etc/passwd" }),
          denial("Edit", { file_path: "/w/repo/../other/x" }),
          denial("Edit", { file_path: 7 }),
        ],
      }),
    });
    expect(report.deniedEdits).toEqual(["AGENTS.md", "docs/x.md", "n.ipynb"]);
  });

  it("GivenNoRefusedEdit_WhenBuilt_ThenTheFieldIsAbsent", () => {
    const report = buildReport({
      outcome: "success",
      workspace: "/w/repo",
      messages: messages({ permission_denials: [{ tool_name: "Read", tool_input: {} }] }),
    });
    expect(report).not.toHaveProperty("deniedEdits");
  });

  it("GivenManyRefusedEdits_WhenBuilt_ThenTheListIsCapped", () => {
    const report = buildReport({
      outcome: "failure",
      workspace: "/w/repo",
      messages: messages({
        permission_denials: Array.from({ length: 40 }, (_, i) => ({
          tool_name: "Edit",
          tool_input: { file_path: `f${i}.md` },
        })),
      }),
    });
    expect(report.deniedEdits).toHaveLength(MAX_DENIED_EDITS);
  });

  it("GivenShortText_WhenTruncated_ThenUnchanged", () => {
    expect(truncate("short")).toBe("short");
  });
});

describe("CLI", () => {
  it("GivenEnv_WhenRun_ThenPrintsOneLineJson", () => {
    const dir = mkdtempSync(join(tmpdir(), "executor-report-"));
    const path = join(dir, "execution.json");
    writeFileSync(path, JSON.stringify(messages({ result: "line one\nline two" })));
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "executor-report.mjs")], {
      encoding: "utf8",
      env: { ...process.env, OUTCOME: "success", EXECUTION_FILE: path },
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "succeeded", tokensOut: 200 });
  });

  it("GivenMaxTurnsEnv_WhenAnOverCapSuccessIsRun_ThenSucceeded", () => {
    const dir = mkdtempSync(join(tmpdir(), "executor-report-"));
    const path = join(dir, "execution.json");
    writeFileSync(
      path,
      JSON.stringify(messages({ num_turns: 81, structured_output: { outcome: "fixed" } })),
    );
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "executor-report.mjs")], {
      encoding: "utf8",
      env: { ...process.env, OUTCOME: "failure", EXECUTION_FILE: path, MAX_TURNS: "80" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "succeeded" });
  });
});

describe("reasonWithCause (sandbox check cause)", () => {
  it("GivenVerifyCheckLeftItsReason_WhenTheReasonIsBuilt_ThenTheCauseFollowsIt", () => {
    const dir = mkdtempSync(join(tmpdir(), "cause-"));
    writeFileSync(join(dir, PROBLEM_FILE), "the check ran a different command\n");
    expect(reasonWithCause("The sandbox check failed", dir)).toBe(
      "The sandbox check failed: the check ran a different command",
    );
  });

  it("GivenNoFileOrNoReason_WhenTheReasonIsBuilt_ThenItIsUnchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "cause-"));
    expect(reasonWithCause("Executor setup failed", dir)).toBe("Executor setup failed");
    expect(reasonWithCause("", dir)).toBe("");
    expect(reasonWithCause("x", undefined)).toBe("x");
  });
});

describe("ranModel (AI-1420)", () => {
  const init = (model) => ({ type: "system", subtype: "init", model });

  it.each([
    ["claude-opus-5-6", "claude-opus-5-6"],
    ["claude-opus-5-6[1m]", "claude-opus-5-6"],
    ["$(id)", null],
    [undefined, null],
  ])("GivenTheLogSays%s_WhenRead_Then%s", (said, model) => {
    expect(ranModel([init(said)])).toBe(model);
  });

  it("GivenARun_WhenReported_ThenTheReportNamesItsModel", () => {
    const messages = [init("claude-opus-5-6"), resultMessage()];
    expect(buildReport({ outcome: "success", messages }).model).toBe("claude-opus-5-6");
    expect(buildReport({ outcome: "success", messages: [resultMessage()] })).not.toHaveProperty(
      "model",
    );
  });
});
