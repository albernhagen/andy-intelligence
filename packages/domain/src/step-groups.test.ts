import { describe, expect, it } from "vitest";
import { CHAT_STEPS } from "./chat-route";
import { LIVE_STEPS, RETIRED_STEPS, STEP_GROUPS, stepGroup, stepsOf } from "./step-groups";

describe("step groups (AI-439)", () => {
  it("GivenEveryLiveStep_WhenGrouped_ThenEachIsInExactlyOneGroupInRunStepOrder", () => {
    const grouped = STEP_GROUPS.flatMap((g) => stepsOf(g));

    expect([...grouped].sort()).toEqual([...LIVE_STEPS].sort());
    const chat: readonly string[] = CHAT_STEPS;
    expect(stepsOf("background")).toEqual(LIVE_STEPS.filter((s) => !chat.includes(s)));
    // AI-770: a retired step is in no group, so no settings screen lists it.
    for (const s of RETIRED_STEPS) expect(grouped).not.toContain(s);
    // ADR-0273: history-only `scout` is in no group either.
    expect(grouped).not.toContain("scout");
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
