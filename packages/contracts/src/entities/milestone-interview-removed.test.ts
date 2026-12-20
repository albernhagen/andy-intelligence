import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { Project } from "../index";

/** AI-959: projects stored while the milestone interview existed still load (ADR-0338). */
describe("milestone interview removed", () => {
  it("GivenAProjectStoredWithAnInterviewMidAccept_WhenRead_ThenItLoadsWithoutIt", () => {
    const stored = {
      ...buildProject({ name: "AI", key: "AI" }),
      milestoneInterview: {
        milestoneId: "m1",
        messages: [{ role: "user", text: "Ship it" }],
        draft: { tickets: [] },
        accept: { status: "queued", startedAt: "2026-12-01T00:00:00.000Z" },
      },
      autopilotInterview: { milestoneId: "m1", ticketKeys: ["AI-1"] },
    };
    const read = Project.parse(stored);
    expect(read.key).toBe("AI");
    expect(read).not.toHaveProperty("milestoneInterview");
    expect(read).not.toHaveProperty("autopilotInterview");
  });
});
