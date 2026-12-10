import { readFileSync } from "node:fs";
import { RUN_PROMPT_MAX } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { agentStepMinutes, taskLimitsLine, withTaskLimits } from "./task-limits";

/** AI-674: tasks see their real turn and time limits. */

/** `LOCAL_LIMITS.maxPromptChars` in apps/local-runner/src/config.ts. */
const LOCAL_RUNNER_PROMPT_CAP = 200_000;

describe("task limits", () => {
  it("GivenTheExecutorWorkflow_ThenItsAgentStepTimeoutsMatchTheTable", () => {
    const yml = readFileSync(
      new URL("../../../.github/workflows/claude-executor.yml", import.meta.url),
      "utf8",
    );
    const line = yml
      .split("\n")
      .find((l) => l.includes("timeout-minutes:") && l.includes("'build' && 55"));
    expect(line).toBeDefined();
    expect(line).toContain(
      "needs.context.outputs.step == 'build' && 55 || ((needs.context.outputs.step == 'sync' || needs.context.outputs.step == 'fix') && 40) || (needs.context.outputs.step == 'summarize' && 10) || (needs.context.outputs.step == 'verify' && 20) || 25",
    );
    expect([
      agentStepMinutes("build"),
      agentStepMinutes("sync"),
      agentStepMinutes("fix"),
      agentStepMinutes("summarize"),
      agentStepMinutes("verify"),
      agentStepMinutes("refine"),
    ]).toEqual([55, 40, 40, 10, 20, 25]);
  });

  it("GivenABuild_WhenItsPromptIsServed_ThenItEndsWithItsTurnCapAndMinutes", () => {
    const prompt = withTaskLimits("Do the ticket.", 150, "build");
    expect(prompt).toBe(`Do the ticket.\n${taskLimitsLine(150, "build")}`);
    expect(prompt).toContain("stops after 150 turns or 55 minutes");
  });

  it("GivenAVerifyPromptAtTheStoredCap_WhenServed_ThenTheLineIsKeptAndFitsBothExecutors", () => {
    const full = "x".repeat(RUN_PROMPT_MAX);
    const served = withTaskLimits(full, 40, "verify");
    expect(served.endsWith(taskLimitsLine(40, "verify"))).toBe(true);
    expect(served).toContain("stops after 40 turns or 20 minutes");
    const yml = readFileSync(
      new URL("../../../.github/workflows/claude-executor.yml", import.meta.url),
      "utf8",
    );
    const cap = Number(/MAX_PROMPT_CHARS: (\d+)/.exec(yml)?.[1]);
    expect(served.length).toBeLessThanOrEqual(cap);
    expect(served.length).toBeLessThanOrEqual(LOCAL_RUNNER_PROMPT_CAP);
  });
});
