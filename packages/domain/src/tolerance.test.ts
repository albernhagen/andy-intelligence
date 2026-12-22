import { describe, expect, it } from "vitest";
import {
  TOLERANCE_DEFAULT,
  answerHold,
  toleranceHold,
  toleranceOf,
  toleranceText,
} from "./tolerance";

const scored = { size: "M", risk: "low", confidence: "medium" } as const;

describe("toleranceOf", () => {
  it("GivenAProjectWithNoToleranceFields_WhenRead_ThenAnySizeLowRiskFairlyConfident", () => {
    expect(toleranceOf({})).toEqual({ size: null, risk: "low", confidence: "medium" });
  });

  it("GivenTheStoredParts_WhenRead_ThenTheSizePartIsTheLargestAutoBuildSize", () => {
    expect(
      toleranceOf({ autoBuildMaxSize: "S", toleranceRisk: "high", toleranceConfidence: "low" }),
    ).toEqual({ size: "S", risk: "high", confidence: "low" });
  });
});

describe("toleranceHold", () => {
  it("GivenATicketAtTheTolerance_WhenChecked_ThenNothingHoldsIt", () => {
    expect(toleranceHold(scored, TOLERANCE_DEFAULT)).toBeNull();
    expect(
      toleranceHold({ ...scored, size: "S", confidence: "high" }, TOLERANCE_DEFAULT),
    ).toBeNull();
  });

  it("GivenAMissingScore_WhenChecked_ThenItIsUnscored", () => {
    expect(toleranceHold({ ...scored, size: null }, TOLERANCE_DEFAULT)).toBe("unscored");
    expect(toleranceHold({ ...scored, risk: null }, TOLERANCE_DEFAULT)).toBe("unscored");
    expect(toleranceHold({ ...scored, confidence: null }, TOLERANCE_DEFAULT)).toBe("unscored");
  });

  it("GivenEachScoreOverTheTolerance_WhenChecked_ThenItNamesThatScore", () => {
    expect(toleranceHold({ ...scored, size: "L" }, TOLERANCE_DEFAULT)).toBe("above_tolerance_size");
    expect(toleranceHold({ ...scored, risk: "medium" }, TOLERANCE_DEFAULT)).toBe(
      "above_tolerance_risk",
    );
    expect(toleranceHold({ ...scored, confidence: "low" }, TOLERANCE_DEFAULT)).toBe(
      "below_tolerance_confidence",
    );
  });

  it("GivenAnySizeAndTheLoosestParts_WhenChecked_ThenAnyScoredTicketIsWithin", () => {
    const loose = { size: null, risk: "high", confidence: "low" } as const;
    expect(toleranceHold({ size: "L", risk: "high", confidence: "low" }, loose)).toBeNull();
  });
});

describe("answerHold", () => {
  it("GivenEachCost_WhenChecked_ThenOnlyReversibleAndDirectionMayBeAnswered", () => {
    expect(answerHold("reversible")).toBeNull();
    expect(answerHold("direction")).toBeNull();
    expect(answerHold("scope")).toBe("costly_answer");
    expect(answerHold("trust")).toBe("costly_answer");
    expect(answerHold("spend")).toBe("costly_answer");
    expect(answerHold(null)).toBe("no_cost_rating");
  });

  it("GivenACheapQuestionAboutSecurityMergesSpendOrGoals_WhenChecked_ThenItWaitsForAndy", () => {
    for (const text of [
      "Should the merge mode allow kept paths?",
      "Store the API key in Secret Manager?",
      "Raise the monthly budget?",
      "Is this the project's goal?",
      "Which permissions does the App need?",
    ]) {
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
    expect(answerHold("direction", "Use a table or a list for the rows?")).toBeNull();
  });
});

describe("toleranceText", () => {
  it("GivenTheDefault_WhenShown_ThenOneLine", () => {
    expect(toleranceText(TOLERANCE_DEFAULT)).toBe(
      "Size up to M · low risk · fairly confident or better",
    );
    expect(toleranceText({ size: null, risk: "high", confidence: "low" })).toBe(
      "Any size · any risk · any confidence",
    );
  });
});
