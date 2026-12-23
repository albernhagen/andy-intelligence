import { describe, expect, it } from "vitest";
import { type ImproveCandidate, rankImproveProblems } from "./improve-run";

const c = (source: ImproveCandidate["source"], key: string, count: number): ImproveCandidate => ({
  source,
  key,
  count,
});

describe("rankImproveProblems", () => {
  it("GivenNoCandidates_WhenRanked_ThenEmpty", () => {
    expect(rankImproveProblems([])).toEqual([]);
  });

  it("GivenOnlyCandidatesSeenZeroTimes_WhenRanked_ThenEmpty", () => {
    expect(rankImproveProblems([c("blockers", "sandbox_network", 0)])).toEqual([]);
  });

  it("GivenMoreThanThreeCandidates_WhenRanked_ThenTheThreeMostFrequentInOrder", () => {
    const ranked = rankImproveProblems([
      c("blockers", "missing_tool", 2),
      c("failure_causes", "timeout", 5),
      c("review_finding_kinds", "authz", 4),
      c("weekly_review_findings", "f-1", 1),
      c("failure_causes", "checks_failed", 3),
    ]);
    expect(ranked.map((r) => r.key)).toEqual(["timeout", "authz", "checks_failed"]);
  });

  it("GivenTiedCounts_WhenRanked_ThenBySourceThenKey", () => {
    const ranked = rankImproveProblems([
      c("weekly_review_findings", "a", 2),
      c("review_finding_kinds", "b", 2),
      c("blockers", "z", 2),
      c("blockers", "y", 2),
    ]);
    expect(ranked.map((r) => `${r.source}:${r.key}`)).toEqual([
      "blockers:y",
      "blockers:z",
      "review_finding_kinds:b",
    ]);
  });

  it("GivenTheSameInputInAnotherOrder_WhenRanked_ThenTheSameAnswer", () => {
    const input = [
      c("failure_causes", "timeout", 2),
      c("blockers", "timeout", 2),
      c("review_finding_kinds", "edge-case", 2),
      c("failure_causes", "quota", 2),
    ];
    expect(rankImproveProblems([...input].reverse())).toEqual(rankImproveProblems(input));
  });

  it("GivenOneProblemListedTwice_WhenRanked_ThenItsCountsAdd", () => {
    const ranked = rankImproveProblems([
      c("failure_causes", "timeout", 2),
      c("blockers", "missing_tool", 3),
      c("failure_causes", "timeout", 2),
    ]);
    expect(ranked).toEqual([c("failure_causes", "timeout", 4), c("blockers", "missing_tool", 3)]);
  });

  it("GivenACapAboveThree_WhenRanked_ThenStillAtMostThree", () => {
    const many = ["a", "b", "c", "d", "e"].map((k) => c("blockers", k, 1));
    expect(rankImproveProblems(many, 10)).toHaveLength(3);
    expect(rankImproveProblems(many, 1)).toHaveLength(1);
  });
});
