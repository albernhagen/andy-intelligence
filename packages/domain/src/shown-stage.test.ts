import { describe, expect, it } from "vitest";
import {
  boardColumns,
  furthestAlongFirst,
  isRefining,
  shownStage,
  shownStageFields,
  workingStep,
} from "./shown-stage";

describe("shownStage (AI-910)", () => {
  it("GivenBacklogTickets_WhenShown_ThenIdeasOrUpNextByTheirUpNextPlace", () => {
    expect(shownStage({ stage: "backlog", upNextRank: null })).toBe("ideas");
    expect(shownStage({ stage: "backlog", upNextRank: "0001" })).toBe("up_next");
  });

  it("GivenABacklogTicketBeingRefined_WhenShown_ThenWorkingAtRefining", () => {
    const t = { stage: "backlog", upNextRank: "0001", refining: true } as const;
    expect(shownStage(t)).toBe("working");
    expect(workingStep(t)).toBe("refining");
  });

  it("GivenEachStoredWorkingStage_WhenShown_ThenWorkingWithItsSubStep", () => {
    const of = (stage: "ready" | "in_progress" | "ready_for_review" | "verifying") => ({
      stage,
      upNextRank: null,
    });
    expect(
      ["ready", "in_progress", "ready_for_review", "verifying"].map((s) =>
        shownStage(of(s as "ready")),
      ),
    ).toEqual(["working", "working", "working", "working"]);
    expect(workingStep(of("ready"))).toBe("ready");
    expect(workingStep(of("in_progress"))).toBe("building");
    expect(workingStep(of("ready_for_review"))).toBe("in_review");
    expect(workingStep(of("verifying"))).toBe("post_deploy_check");
  });

  it("GivenDoneOrCancelled_WhenShown_ThenThemselvesWithNoSubStep", () => {
    expect(shownStage({ stage: "done", upNextRank: null })).toBe("done");
    expect(shownStage({ stage: "cancelled", upNextRank: null })).toBe("cancelled");
    expect(workingStep({ stage: "done", upNextRank: null })).toBeNull();
    expect(workingStep({ stage: "backlog", upNextRank: "1" })).toBeNull();
  });

  it("GivenATicket_WhenAskedForItsFields_ThenPlainNamesBesideTheStoredStage", () => {
    expect(shownStageFields({ stage: "in_progress", upNextRank: null })).toEqual({
      shownStage: "Working",
      workingStep: "Building",
    });
    expect(shownStageFields({ stage: "backlog", upNextRank: null })).toEqual({
      shownStage: "Ideas",
      workingStep: null,
    });
  });

  it("GivenRuns_WhenAskedIfRefining_ThenOnlyAQueuedOrRunningRefine", () => {
    expect(isRefining({ step: "refine", status: "running" })).toBe(true);
    expect(isRefining({ step: "refine", status: "queued" })).toBe(true);
    expect(isRefining({ step: "refine", status: "failed" })).toBe(false);
    expect(isRefining({ step: "build", status: "running" })).toBe(false);
    expect(isRefining(null)).toBe(false);
  });
});

describe("board columns (AI-910)", () => {
  it("GivenArchivedHiddenOrShown_WhenColumnsAreListed_ThenFourStagesAndCancelledOnlyWhenShown", () => {
    expect(boardColumns(false)).toEqual(["ideas", "up_next", "working", "done"]);
    expect(boardColumns(true)).toEqual(["ideas", "up_next", "working", "done", "cancelled"]);
  });

  it("GivenCardsAtEachStep_WhenWorkingIsOrdered_ThenFurthestAlongFirstAndEachStepKeepsItsOrder", () => {
    const order = furthestAlongFirst({
      refining: ["r"],
      ready: ["q1", "q2"],
      building: ["b"],
      in_review: ["v"],
      post_deploy_check: ["p"],
    });
    expect(order).toEqual(["p", "v", "b", "q1", "q2", "r"]);
  });
});
