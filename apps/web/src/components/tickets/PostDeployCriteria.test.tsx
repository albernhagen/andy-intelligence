import { describe, expect, it } from "vitest";
import { POST_DEPLOY_CRITERIA_MAX, POST_DEPLOY_CRITERION_MAX } from "@andy/contracts";
import { postDeploySummary, tickBlock } from "./PostDeployCriteria";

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

describe("tickBlock (ADR-0270 caps)", () => {
  it("GivenACriterionOverTheCap_WhenAsked_ThenItSaysToShortenIt", () => {
    expect(tickBlock("x".repeat(POST_DEPLOY_CRITERION_MAX + 1), new Set())).toContain("Too long");
    expect(tickBlock("x".repeat(POST_DEPLOY_CRITERION_MAX), new Set())).toBeNull();
  });

  it("GivenTheCapOfTicks_WhenAnotherIsAsked_ThenItSaysSoButATickedOneCanStillBeUnticked", () => {
    const full = new Set(Array.from({ length: POST_DEPLOY_CRITERIA_MAX }, (_, i) => `c${i}`));
    expect(tickBlock("new", full)).toContain(`At most ${POST_DEPLOY_CRITERIA_MAX}`);
    expect(tickBlock("c0", full)).toBeNull();
  });
});
