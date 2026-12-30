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

  it("GivenAQuestionAboutMergeRules_WhenChecked_ThenItWaitsForAndy", () => {
    for (const text of [
      "Should the merge mode be all-clean?",
      "Turn on auto-merge for Dependabot PRs?",
      "Who merges App PRs?",
      "Merge it by hand once green?",
      "Should these PRs merge without a review?",
      "Add the check to the merge queue's rules?",
      // Security review of PR 1265: merge policy in other words still waits.
      "Should agents merge their own PRs?",
      "Merge PRs automatically once green?",
      "Merge on red CI?",
      "Allow merging kept-path changes without Andy?",
      "Wait for MEDI-275 to merge, then merge this one without review?",
      // Adversarial review of PR 1265.
      "Should agent PRs merge automatically when checks are green?",
      "Should Dependabot PRs be merged on green?",
      "Require two approvals before merging?",
      "Should the agent merge PRs itself?",
      "Should agent PRs be merged without review?",
      "Can the PR be merged on red CI?",
      "Should kept-path PRs be merged by Andy only?",
      "Should we wait for review to merge?",
      "Should agents wait for green CI, then be allowed to merge?",
      "Should agent PRs wait for Andy's approval to merge?",
      "Should PRs wait for checks to pass to merge?",
      // A sensitive word inside an ordering phrase still counts.
      "Should we hold for MEDI-275, which changes branch protection, to merge?",
      "Wait until MEDI-275 rotates the token and has merged?",
      "Should MEDI-5 be merged on red CI?",
      "Should MEDI-5 be merged by Andy only?",
      "Can MEDI-5 be merged when checks are yellow?",
      "Wait for MEDI-1 so agents can merge PRs themselves, to merge?",
      "Should MEDI-1 (lets agents merge their own PRs) be merged first?",
      "Wait for MEDI-1 MERGE rules change to merge?",
      "Should X-1 be merged first, bypassing review?",
      "Should MEDI-2 be merged first, without Andy?",
    ]) {
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
  });

  it("GivenAQuestionThatOrdersWorkByAMerge_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const text of [
      "Should MEDI-334 wait until MEDI-275 has merged?\nWait for MEDI-275 to merge first",
      "Must MEDI-336 be merged before MEDI-356 is built?\nWait for MEDI-336 to merge first",
      "Should this ticket wait for MEDI-338 to merge, then reuse its factor?",
      // Live MEDI questions (Dec 30), with the ticket's plain description in brackets.
      "Should MEDI-334 (blend the forecast models with their average) wait until MEDI-275 (adds the per-model inConsensus flag that keeps AIGFS out) has merged?",
      "Must MEDI-336 (score each model's forecasts against what happened) be merged before MEDI-356 (backfill score history) is built?",
    ]) {
      expect(answerHold("scope", text)).toBeNull();
      expect(answerHold("direction", text)).toBeNull();
    }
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
