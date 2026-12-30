import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { Project } from "../index";

/** AI-1369 (ADR-0669): projects stored with the Tolerance's risk and confidence still load. */
describe("tolerance risk and confidence removed", () => {
  it("GivenAProjectAndDropStoredWithRiskAndConfidence_WhenRead_ThenItLoadsWithOnlyTheSize", () => {
    const old = { size: "M", risk: "low", confidence: "medium" };
    const stored = {
      ...buildProject({ name: "AI", key: "AI" }),
      toleranceRisk: "high",
      toleranceConfidence: "low",
      toleranceDrop: {
        week: "2026-12-14T00:00:00.000Z",
        at: "2026-12-21T09:00:00.000Z",
        previous: old,
        lowered: { ...old, size: "S" },
        ticketId: "t1",
      },
    };
    const read = Project.parse(stored);
    expect(read).not.toHaveProperty("toleranceRisk");
    expect(read).not.toHaveProperty("toleranceConfidence");
    expect(read.toleranceDrop?.previous).toEqual({ size: "M" });
    expect(read.toleranceDrop?.lowered).toEqual({ size: "S" });
  });
});
