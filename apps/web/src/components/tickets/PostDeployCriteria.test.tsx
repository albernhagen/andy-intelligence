import { describe, expect, it } from "vitest";
import { postDeploySummary } from "./PostDeployCriteria";

const criteria = ["shows the picker", "stores the cost"];

describe("postDeploySummary (ADR-0270)", () => {
  it("GivenAnUnjudgedTicket_WhenSummed_ThenItSaysHealthCheckOnlyUntilOneIsTicked", () => {
    const s = postDeploySummary({ acceptanceCriteria: criteria, postDeployCriteria: null });
    expect(s.line).toBe("Not judged yet: health check only");
    expect(s.detail).toContain("deployed, not verified");
  });

  it("GivenNoTickedCriterion_WhenSummed_ThenHealthCheckOnly", () => {
    const s = postDeploySummary({ acceptanceCriteria: criteria, postDeployCriteria: [] });
    expect(s.line).toBe("Health check only");
  });

  it("GivenATickThatNoLongerMatchesACriterion_WhenSummed_ThenItDoesNotCount", () => {
    const s = postDeploySummary({ acceptanceCriteria: criteria, postDeployCriteria: ["old text"] });
    expect(s.line).toBe("Health check only");
  });

  it("GivenOneOfTwoTicked_WhenSummed_ThenItCountsThem", () => {
    const s = postDeploySummary({
      acceptanceCriteria: criteria,
      postDeployCriteria: ["stores the cost"],
    });
    expect(s.line).toBe("Post-deploy check on 1 of 2 criteria");
  });
});
