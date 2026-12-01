import type { NeedsYouReason, Run } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { adviceLine, failureReason, needsYouAdvice, needsYouReasonOf } from "./needs-you-reason";

const AT = "2026-12-01T05:00:00.000Z";
const reason = (over: Partial<NeedsYouReason> = {}): NeedsYouReason => ({
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "Agent stopped: error_max_turns",
  logUrl: "https://github.com/o/r/actions/runs/1",
  at: AT,
  ...over,
});

describe("needsYouAdvice", () => {
  it("GivenATicketAFailedTaskFlagged_WhenAdvised_ThenTheReasonAndARestart", () => {
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(advice).toMatchObject({
      platform: false,
      headline: "The build task failed",
      reason: "Agent stopped: error_max_turns",
      nextStep: "Check the task's log, then start the build task again.",
      runId: "run-1",
      logUrl: "https://github.com/o/r/actions/runs/1",
    });
    expect(adviceLine(advice)).toBe("The build task failed: Agent stopped: error_max_turns");
  });

  it("GivenThePlatformFailedBeforeTheAgentRan_WhenAdvised_ThenItSaysARestartWontHelp", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "platform_failed", reason: "The sandbox check failed" }),
    })!;
    expect(advice.platform).toBe(true);
    expect(advice.headline).toBe("The platform failed before the build agent ran");
    expect(advice.nextStep).toMatch(/^Not your ticket's fault: the platform needs a fix\./);
    expect(advice.nextStep).toMatch(/won't help until it is fixed\.$/);
  });

  it("GivenALostLocalTask_WhenAdvised_ThenTheRunnerChoices", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "task_lost", reason: "" }),
    })!;
    expect(adviceLine(advice)).toBe("The local build task was lost");
    expect(advice.nextStep).toMatch(/once the runner is back/);
  });

  it("GivenNoStoredReasonOrAClearedFlag_WhenAdvised_ThenNull", () => {
    expect(needsYouAdvice({ needsAttention: true, needsYouReason: null })).toBeNull();
    expect(needsYouAdvice({ needsAttention: false, needsYouReason: reason() })).toBeNull();
  });
});

describe("failureReason", () => {
  it("GivenALongReport_WhenCut_ThenItsFirstLineWithinTheStoredLength", () => {
    expect(failureReason("\n  first line \nsecond")).toBe("first line");
    expect(failureReason(null)).toBe("");
    const cut = failureReason("x".repeat(400));
    expect(cut).toHaveLength(300);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("needsYouReasonOf", () => {
  const run = (executorRun?: string) =>
    ({ id: "run-1", step: "build", links: { executorRun } }) as Pick<Run, "id" | "step" | "links">;

  it("GivenARunWithALog_WhenStored_ThenItsHttpsLogLink", () => {
    expect(needsYouReasonOf(run("https://x.test/log"), "task_failed", "why", new Date(AT))).toEqual(
      reason({ reason: "why", logUrl: "https://x.test/log" }),
    );
  });

  it("GivenNoLogOrANonHttpsOne_WhenStored_ThenNoLink", () => {
    expect(needsYouReasonOf(run(), "task_failed", "why", new Date(AT)).logUrl).toBeNull();
    expect(
      needsYouReasonOf(run("http://x.test/log"), "task_failed", "why", new Date(AT)).logUrl,
    ).toBeNull();
  });
});
