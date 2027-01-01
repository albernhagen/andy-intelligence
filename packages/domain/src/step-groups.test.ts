import { RunStep } from "@andy/contracts";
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
    // AI-1536: the weekly summary is gone; its step stays readable on old runs and configs.
    expect(LIVE_STEPS).not.toContain("summary-chat");
    expect(RunStep.parse("summary-chat")).toBe("summary-chat");
    // AI-1535: so is the project digest's summary.
    expect(LIVE_STEPS).not.toContain("summarize");
    expect(RunStep.parse("summarize")).toBe("summarize");
  });

  it("GivenTheFiveGroups_WhenListed_ThenChatPlanningBuildingReviewingWeeklyReviews", () => {
    expect(STEP_GROUPS).toEqual(["chat", "planning", "building", "reviewing", "weekly-reviews"]);
    expect(stepsOf("chat")).toEqual(["refine-chat", "chat"]);
    expect(stepsOf("building")).toEqual(["build", "sync", "fix"]);
    expect(stepGroup("refine")).toBe("planning");
    expect(stepGroup("epic-chat")).toBe("planning");
    expect(stepsOf("weekly-reviews")).toEqual([
      "architecture-review",
      "design-review",
      "product-review",
      "merged-pr-audit",
      "improve",
    ]);
    expect(stepGroup("review")).toBe("reviewing");
    expect(stepGroup("verify")).toBe("reviewing");
  });
});
