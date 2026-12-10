import { RoutedStep } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { CHAT_STEPS } from "./chat-route";
import { STEP_GROUPS, stepGroup, stepsOf } from "./step-groups";

describe("step groups (AI-439)", () => {
  it("GivenEveryRoutedStep_WhenGrouped_ThenEachIsInExactlyOneGroupInRunStepOrder", () => {
    const grouped = STEP_GROUPS.flatMap((g) => stepsOf(g));

    expect([...grouped].sort()).toEqual([...RoutedStep.options].sort());
    const chat: readonly string[] = CHAT_STEPS;
    expect(stepsOf("background")).toEqual(RoutedStep.options.filter((s) => !chat.includes(s)));
  });

  it("GivenTheChatSteps_WhenGrouped_ThenTheyAreChatAndAgentTasksAreBackground", () => {
    expect(stepsOf("chat")).toEqual([
      "brief-chat",
      "plan-chat",
      "ideate-chat",
      "milestone-chat",
      "refine-chat",
      "epic-chat",
      "summary-chat",
      "chat",
    ]);
    expect(stepGroup("build")).toBe("background");
    expect(stepGroup("summarize")).toBe("background");
  });
});
