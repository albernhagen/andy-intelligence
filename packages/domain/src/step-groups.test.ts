import { describe, expect, it } from "vitest";
import { LIVE_STEPS, RETIRED_STEPS, STEP_GROUPS, stepGroup, stepsOf } from "./step-groups";

describe("step groups (AI-777)", () => {
  it("GivenEveryLiveStep_WhenGrouped_ThenEachIsInExactlyOneGroupInRunStepOrder", () => {
    const grouped = STEP_GROUPS.flatMap((g) => stepsOf(g));

    expect([...grouped].sort()).toEqual([...LIVE_STEPS].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
    // AI-770: a retired step is in no group, so no settings screen lists it.
    for (const s of RETIRED_STEPS) expect(grouped).not.toContain(s);
    // ADR-0273: history-only `scout` is in no group either.
    expect(grouped).not.toContain("scout");
  });

  it("GivenTheFourGroups_WhenListed_ThenChatPlanningBuildingReviewing", () => {
    expect(STEP_GROUPS).toEqual(["chat", "planning", "building", "reviewing"]);
    expect(stepsOf("chat")).toEqual(["refine-chat", "chat"]);
    expect(stepsOf("building")).toEqual(["build", "sync", "fix"]);
    expect(stepGroup("refine")).toBe("planning");
    expect(stepGroup("epic-chat")).toBe("planning");
    expect(stepGroup("summary-chat")).toBe("reviewing");
    expect(stepGroup("verify")).toBe("reviewing");
  });
});
