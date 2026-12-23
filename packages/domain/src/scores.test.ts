import { describe, expect, it } from "vitest";
import type { RefineOutput } from "@andy/contracts";
import {
  attention,
  attentionBreakdown,
  attentionScore,
  highestAttention,
  highestLevel,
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

describe("attentionScore", () => {
  const reasons = {
    riskReason: "touches auth",
    confidenceReason: "plan unclear",
    productImpactReason: null,
    architectureImpactReason: "new port",
  };

  it("GivenSetParts_WhenScored_ThenTheRolledUpLevelAndEachSetPartWithItsReason", () => {
    const ticket = { ...scored("1", "S", "low", "low", null, "medium"), ...reasons };
    expect(attentionScore(ticket)).toEqual({
      attention: "high",
      attentionParts: [
        { part: "risk", level: "low", reason: "touches auth" },
        { part: "architectureImpact", level: "medium", reason: "new port" },
        { part: "confidence", level: "low", reason: "plan unclear" },
      ],
    });
  });

  it("GivenAPartWithoutAReason_WhenScored_ThenItsReasonIsNull", () => {
    const ticket = { ...scored("1", "S", null, null, "medium"), ...reasons };
    expect(attentionScore(ticket)).toEqual({
      attention: "medium",
      attentionParts: [{ part: "productImpact", level: "medium", reason: null }],
    });
  });

  it.each([scored("1", "S", null, null), scored("1", "S", null, "low")])(
    "GivenNoRiskOrImpact%#_WhenScored_ThenNullAndNoParts",
    (ticket) => {
      expect(attentionScore({ ...ticket, ...reasons })).toEqual({
        attention: null,
        attentionParts: [],
      });
    },
  );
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

describe("attentionBreakdown", () => {
  it("GivenEveryPart_WhenListed_ThenEachHasItsReasonInReadingOrder", () => {
    const parts = attentionBreakdown({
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
      { label: "Product impact", value: "medium", reason: "Andy sees it" },
      { label: "Architecture impact", value: "low", reason: "no new port" },
      { label: "Confidence", value: "low", reason: "one guess" },
    ]);
  });

  it("GivenMissingPartsAndBlankReasons_WhenListed_ThenPartsLeftOutAndReasonsNull", () => {
    const parts = attentionBreakdown({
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
    expect(attentionBreakdown({})).toEqual([]);
  });
});

describe("highestAttention", () => {
  const t = (
    risk: Scored["risk"],
    confidence: Scored["confidence"] = null,
    stage: "backlog" | "done" | "cancelled" = "backlog",
  ) => ({ stage, risk, confidence, productImpact: null, architectureImpact: null });

  it("GivenScoredTickets_WhenRead_ThenHighestAttention", () => {
    expect(highestAttention([t("low"), t("medium"), t(null)])).toBe("medium");
  });

  it("GivenLowConfidence_WhenRead_ThenItsRaisedLevelCounts", () => {
    expect(highestAttention([t("medium", "low"), t("medium")])).toBe("high");
  });

  it("GivenDoneTicket_WhenRead_ThenItCounts", () => {
    expect(highestAttention([t("high", null, "done"), t("low")])).toBe("high");
  });

  it("GivenCancelledTicket_WhenRead_ThenLeftOut", () => {
    expect(highestAttention([t("high", null, "cancelled"), t("low")])).toBe("low");
  });

  it("GivenNoScoredTicket_WhenRead_ThenNull", () => {
    expect(highestAttention([t(null), t(null, "low")])).toBeNull();
    expect(highestAttention([])).toBeNull();
  });
});

describe("highestLevel", () => {
  it("GivenLevels_WhenRead_ThenHighest", () => {
    expect(highestLevel(["low", null, "medium"])).toBe("medium");
  });

  it("GivenOnlyNulls_WhenRead_ThenNull", () => {
    expect(highestLevel([null, null])).toBeNull();
  });
});
