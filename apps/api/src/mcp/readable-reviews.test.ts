import { describe, expect, it } from "vitest";
import type { ToolDeps } from "./tools";
import { readableWaitingReviews } from "./tools-tickets";

describe("readableWaitingReviews (AI-483)", () => {
  it("GivenReviewsOnTwoProjects_WhenTheCallerReadsOne_ThenOnlyItsReviewsShow", async () => {
    const deps = {
      actor: "user:u",
      projectAccess: { canRead: (_actor: string, id: string) => Promise.resolve(id === "trl") },
      milestoneReviews: {
        waiting: () => Promise.resolve([{ projectId: "trl" }, { projectId: "other" }]),
      },
    } as unknown as ToolDeps;
    expect(await readableWaitingReviews(deps)).toEqual([{ projectId: "trl" }]);
  });

  it("GivenNoReviewService_ThenNone", async () => {
    const deps = { actor: "user:u", projectAccess: {} } as unknown as ToolDeps;
    expect(await readableWaitingReviews(deps)).toEqual([]);
  });
});
