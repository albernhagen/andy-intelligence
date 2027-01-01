import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { NeedsYouReason, Project } from "../index";

/** AI-1369 (ADR-0669): projects stored with the Tolerance's risk and confidence still load. */
describe("tolerance risk and confidence removed", () => {
  it("GivenAProjectStoredWithRiskAndConfidence_WhenRead_ThenItLoadsWithOnlyTheSize", () => {
    const stored = {
      ...buildProject({ name: "AI", key: "AI" }),
      toleranceRisk: "high",
      toleranceConfidence: "low",
    };
    const read = Project.parse(stored);
    expect(read).not.toHaveProperty("toleranceRisk");
    expect(read).not.toHaveProperty("toleranceConfidence");
  });
});

/** AI-1543 (ADR-0778): what the removed weekly guard stored still loads. */
describe("tolerance guard removed", () => {
  it("GivenAProjectTheGuardLowered_WhenRead_ThenItKeepsTheLowerToleranceAndDropsTheGuardsRecord", () => {
    const stored = {
      ...buildProject({ name: "AI", key: "AI" }),
      autoBuildMaxSize: "S",
      toleranceDrop: {
        week: "2026-12-14T00:00:00.000Z",
        at: "2026-12-21T09:00:00.000Z",
        previous: { size: "M" },
        lowered: { size: "S" },
        ticketId: "t1",
      },
      toleranceDropLog: [
        { week: "2026-12-14T00:00:00.000Z", outcomes: ["reverts"], restored: false, first: true },
      ],
      outcomeLimits: { reverts: 2 },
    };
    const read = Project.parse(stored);
    expect(read.autoBuildMaxSize).toBe("S");
    for (const field of ["toleranceDrop", "toleranceDropLog", "outcomeLimits"]) {
      expect(read).not.toHaveProperty(field);
    }
  });

  it("GivenAStoredToleranceLoweredFlag_WhenRead_ThenItStillParses", () => {
    const flag = {
      kind: "system",
      cause: "tolerance_lowered",
      note: "Needs you: a number crossed its line.",
      at: "2026-12-21T09:00:00.000Z",
    };
    expect(NeedsYouReason.parse(flag)).toEqual(flag);
  });
});
