import { describe, expect, it } from "vitest";
import { systemReviewRun } from "../testing/system-review-store";
import {
  SYSTEM_REVIEW_LIMITS,
  SystemReviewRun,
  severityCounts,
  systemReviewRunId,
  verdictFor,
  worstFirst,
} from "./system-review";

describe("SystemReviewRun", () => {
  it("GivenAValidRun_WhenParsed_ThenAccepted", () => {
    expect(SystemReviewRun.parse(systemReviewRun())).toEqual(systemReviewRun());
  });

  it("GivenTooManyFindingsOrABadId_WhenParsed_ThenRejected", () => {
    const f = systemReviewRun().findings[0]!;
    const many = Array.from({ length: SYSTEM_REVIEW_LIMITS.findings + 1 }, () => f);
    expect(SystemReviewRun.safeParse(systemReviewRun({ findings: many })).success).toBe(false);
    expect(SystemReviewRun.safeParse(systemReviewRun({ id: "a/b" })).success).toBe(false);
    const badFinding = { ...f, id: "has space" };
    expect(SystemReviewRun.safeParse(systemReviewRun({ findings: [badFinding] })).success).toBe(
      false,
    );
  });
});

describe("verdictFor", () => {
  const counts = (over = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, ...over });
  it.each([
    [counts(), "pass"],
    [counts({ low: 4 }), "pass"],
    [counts({ medium: 1 }), "concerns"],
    [counts({ high: 1, low: 2 }), "concerns"],
    [counts({ critical: 1 }), "fail"],
  ] as const)("Given %o_WhenJudged_Then%s", (c, verdict) => {
    expect(verdictFor(c)).toBe(verdict);
  });
});

describe("severity helpers", () => {
  it("GivenMixedFindings_WhenSortedAndCounted_ThenWorstFirstStable", () => {
    const xs = [
      { id: "a", severity: "low" as const },
      { id: "b", severity: "critical" as const },
      { id: "c", severity: "low" as const },
      { id: "d", severity: "high" as const },
    ];
    expect(worstFirst(xs).map((x) => x.id)).toEqual(["b", "d", "a", "c"]);
    expect(severityCounts(xs)).toEqual({ critical: 1, high: 1, medium: 0, low: 2 });
  });
});

describe("systemReviewRunId", () => {
  it("GivenEachSource_WhenIdentified_ThenStableAndSafeAsADocumentId", () => {
    expect(
      systemReviewRunId(
        { kind: "milestone_review", milestoneId: "m1", milestoneName: "M1", reviewRunId: "r/9" },
        "product",
      ),
    ).toBe("milestone-m1-r-9-product");
    expect(systemReviewRunId(systemReviewRun().source, "security")).toBe("security-o-r-7");
  });
});
