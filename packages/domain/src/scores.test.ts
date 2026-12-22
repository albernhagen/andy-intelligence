import { describe, expect, it } from "vitest";
import type { RefineOutput } from "@andy/contracts";
import {
  attention,
  attentionParts,
  scoreFills,
  scoreMarkers,
  sortByStartScore,
  startScore,
  type Scored,
} from "./scores";

const scored = (
  rank: string,
  size: Scored["size"],
  risk: Scored["risk"],
  confidence: Scored["confidence"],
  productImpact: Scored["productImpact"] = null,
  architectureImpact: Scored["architectureImpact"] = null,
) => ({ rank, size, risk, confidence, productImpact, architectureImpact });
const order = (list: ReturnType<typeof scored>[]) => sortByStartScore(list).map((t) => t.rank);

describe("scoreFills", () => {
  const output = {
    risk: "high",
    riskReason: "touches auth",
    confidence: "medium",
    confidenceReason: "one guess",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "medium",
    architectureImpactReason: "a new port",
  } as RefineOutput;
  const unscored = {
    risk: null,
    confidence: null,
    productImpact: null,
    architectureImpact: null,
  } as const;

  it("GivenSetImpacts_WhenFilled_ThenBothImpactsAndTheirReasonsStayAndRiskIsStillFilled", () => {
    const fills = scoreFills(
      { ...unscored, productImpact: "high", architectureImpact: "high" },
      output,
    );
    expect(fills).toEqual({
      risk: "high",
      riskReason: "touches auth",
      confidence: "medium",
      confidenceReason: "one guess",
    });
  });

  it("GivenOnlyProductImpactSet_WhenFilled_ThenArchitectureImpactIsStillFilled", () => {
    const fills = scoreFills({ ...unscored, productImpact: "high" }, output);
    expect(fills).not.toHaveProperty("productImpact");
    expect(fills).not.toHaveProperty("productImpactReason");
    expect(fills).toMatchObject({
      architectureImpact: "medium",
      architectureImpactReason: "a new port",
    });
  });

  it("GivenNoTicket_WhenFilled_ThenEveryScoreAndReasonIsWritten", () => {
    expect(scoreFills(null, output)).toEqual(output);
  });
});

describe("attention", () => {
  it("GivenNoPartSet_WhenRead_ThenItIsNullEvenWithLowConfidence", () => {
    expect(attention(scored("1", "S", null, "low"))).toBeNull();
  });

  it.each([
    [scored("1", "S", "low", "high"), "low"],
    [scored("1", "S", "low", "high", "medium", "low"), "medium"],
    [scored("1", "S", null, null, null, "high"), "high"],
    [scored("1", "S", "medium", "medium", "low", null), "medium"],
    [scored("1", "S", null, null, "low", "medium"), "medium"],
  ] as const)("GivenSetParts%#_WhenRead_ThenTheHighestPartWins", (ticket, level) => {
    expect(attention(ticket)).toBe(level);
  });

  it.each([
    [scored("1", "S", "low", "low"), "medium"],
    [scored("1", "S", "low", "low", "medium"), "high"],
    [scored("1", "S", null, "low", null, "high"), "high"],
  ] as const)("GivenLowConfidence%#_WhenRead_ThenItRisesOneLevelUpToHigh", (ticket, level) => {
    expect(attention(ticket)).toBe(level);
  });
});

describe("startScore", () => {
  it.each([
    [scored("1", "S", "low", "high"), "S · low attention"],
    [scored("1", "M", "medium", "medium"), "M · medium attention"],
    [scored("1", "L", "low", "low", null, "high"), "L · high attention"],
    [scored("1", "S", null, null), "S"],
    [scored("1", null, "high", null), "high attention"],
    [scored("1", null, null, null), ""],
  ] as const)("GivenScores%#_WhenLabelled_ThenTheLabelNamesOnlyWhatIsSet", (ticket, label) => {
    expect(startScore(ticket)).toBe(label);
  });

  it("GivenOnlyConfidence_WhenMarkersAreRead_ThenOnlySizeAppears", () => {
    expect(scoreMarkers(scored("1", "S", null, "low"))).toEqual({ size: "S" });
  });
});

describe("sortByStartScore", () => {
  it("GivenDifferentSizes_WhenSorted_ThenSmallestFirstEvenWithWorseRisk", () => {
    expect(order([scored("1", "L", "low", "high"), scored("2", "S", "high", "low")])).toEqual([
      "2",
      "1",
    ]);
  });

  it("GivenTheSameSize_WhenSorted_ThenLowestRiskThenHighestConfidence", () => {
    expect(
      order([
        scored("1", "S", "medium", "high"),
        scored("2", "S", "low", "low"),
        scored("3", "S", "low", "high"),
      ]),
    ).toEqual(["3", "2", "1"]);
  });

  it("GivenMissingScores_WhenSorted_ThenTheySortAfterRealOnes", () => {
    expect(
      order([
        scored("1", null, "low", "high"),
        scored("2", "L", null, "high"),
        scored("3", "L", "high", "high"),
      ]),
    ).toEqual(["3", "2", "1"]);
  });

  it("GivenTies_WhenSorted_ThenBoardRankDecidesWhateverTheInputOrder", () => {
    expect(order([scored("2", "S", "low", "high"), scored("1", "S", "low", "high")])).toEqual([
      "1",
      "2",
    ]);
  });

  it("GivenAList_WhenSorted_ThenTheInputAndItsRanksStayAsTheyWere", () => {
    const input = [scored("1", "L", null, null), scored("2", "S", null, null)];
    const before = structuredClone(input);
    sortByStartScore(input);
    expect(input).toEqual(before);
  });
});

describe("attentionParts", () => {
  it("GivenEveryPart_WhenListed_ThenEachHasItsReasonInReadingOrder", () => {
    const parts = attentionParts({
      size: "M",
      sizeReason: "two screens",
      risk: "high",
      riskReason: "touches auth",
      confidence: "low",
      confidenceReason: "one guess",
      productImpact: "medium",
      productImpactReason: "Andy sees it",
      architectureImpact: "low",
      architectureImpactReason: "no new port",
    });
    expect(parts).toEqual([
      { label: "Size", value: "M", reason: "two screens" },
      { label: "Risk", value: "high", reason: "touches auth" },
      { label: "Confidence", value: "low", reason: "one guess" },
      { label: "Product impact", value: "medium", reason: "Andy sees it" },
      { label: "Architecture impact", value: "low", reason: "no new port" },
    ]);
  });

  it("GivenMissingPartsAndBlankReasons_WhenListed_ThenPartsLeftOutAndReasonsNull", () => {
    const parts = attentionParts({
      size: null,
      sizeReason: "orphan reason",
      risk: "medium",
      riskReason: "   ",
      productImpact: "low",
    });
    expect(parts).toEqual([
      { label: "Risk", value: "medium", reason: null },
      { label: "Product impact", value: "low", reason: null },
    ]);
  });

  it("GivenNoScores_WhenListed_ThenEmpty", () => {
    expect(attentionParts({})).toEqual([]);
  });
});
