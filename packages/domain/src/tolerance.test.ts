import { describe, expect, it } from "vitest";
import { TOLERANCE_DEFAULT, answerHold, toleranceOf, toleranceText } from "./tolerance";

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

describe("answerHold", () => {
  it("GivenEachCost_WhenChecked_ThenOnlyTrustAndSpendWaitForAndy", () => {
    expect(answerHold("reversible")).toBeNull();
    expect(answerHold("direction")).toBeNull();
    expect(answerHold("scope")).toBeNull();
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
      "Move this epic to the next milestone?",
      "Give the bot write access to the repo?",
    ]) {
      expect(answerHold("scope", text)).toBe("sensitive_answer");
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
    expect(answerHold("direction", "Use a table or a list for the rows?")).toBeNull();
  });
});

describe("answerHold: answers only Andy has (AI-1199)", () => {
  it("GivenAFactsGap_WhenChecked_ThenItWaitsForAndy", () => {
    expect(answerHold("facts", "How many turns were cut off?\n12 of 40", "12 of 40")).toBe(
      "facts_needed",
    );
  });

  it("GivenARecommendedAnswerThatIsATaskForAndy_WhenChecked_ThenItWaitsWhateverTheCost", () => {
    for (const answer of [
      "Paste the card's rows (step, chat turns, cut off) for the two weeks into the ticket.",
      "Please share the dashboard numbers.",
      "Provide the counts from production.",
      "Look up the value in the console.",
      "Ask Andy to paste the card's rows into the ticket.",
      "Andy pastes the numbers.",
      "Get the counts from the Dashboards card.",
    ]) {
      expect(answerHold("direction", `What does the card show?\n${answer}`, answer)).toBe(
        "facts_needed",
      );
    }
  });

  it("GivenAnOrdinaryRecommendation_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const answer of [
      "Use a table",
      "Send it to Up next",
      "Copy the existing pattern",
      "Provide a retry button",
      "Share the helper between both routes",
      "Attach the footer to the layout",
      "Fill in the missing criteria",
    ]) {
      expect(answerHold("direction", answer, answer)).toBeNull();
    }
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
