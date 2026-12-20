import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { Project } from "../index";

/** AI-961: projects stored with a project plan or a plan chat still load (ADR-0344). */
describe("project plan removed", () => {
  it("GivenAProjectStoredWithAPlanAndAPlanChat_WhenRead_ThenItLoadsWithoutThem", () => {
    const stored = {
      ...buildProject({ name: "AI", key: "AI" }),
      projectPlan: {
        status: "approving",
        proposal: { summary: "S", milestones: [], questions: [] },
        epicIds: ["e1"],
      },
      planChat: { messages: [{ role: "user", text: "Plan it" }], rev: "r1" },
    };
    const read = Project.parse(stored);
    expect(read.key).toBe("AI");
    expect(read).not.toHaveProperty("projectPlan");
    expect(read).not.toHaveProperty("planChat");
  });
});
