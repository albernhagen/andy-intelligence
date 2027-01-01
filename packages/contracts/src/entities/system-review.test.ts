import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { systemReviewRun } from "../testing/system-review-store";
import {
  LIVE_WEEKLY_REVIEW_TYPES,
  ProjectSystemReviews,
  systemFindingAnchor,
  SYSTEM_REVIEW_LIMITS,
  SystemReviewRun,
  WEEKLY_REVIEW_STEPS,
  WeeklyReviewOutput,
  severityCounts,
  systemReviewRunId,
  verdictFor,
  weeklyReviewTypeOf,
  worstFirst,
} from "./system-review";

describe("SystemReviewRun", () => {
  it("GivenAValidRun_WhenParsed_ThenAccepted", () => {
    expect(SystemReviewRun.parse(systemReviewRun())).toEqual(systemReviewRun());
  });

  it("GivenASkippedWeekOrAReviewedCommit_WhenParsed_ThenAcceptedAndAPartialCommitRejected", () => {
    const run = systemReviewRun({ verdict: "skipped", reviewedCommit: "a".repeat(40) });
    expect(SystemReviewRun.parse(run)).toEqual(run);
    expect(SystemReviewRun.safeParse({ ...run, reviewedCommit: "abc1234" }).success).toBe(false);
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

describe("weekly reviews (AI-588)", () => {
  it("GivenEachWeeklyType_WhenItsStepIsMapped_ThenTheStepMapsBack", () => {
    for (const [type, step] of Object.entries(WEEKLY_REVIEW_STEPS)) {
      expect(weeklyReviewTypeOf(step)).toBe(type);
    }
    expect(weeklyReviewTypeOf("milestone-review")).toBeNull();
    expect(LIVE_WEEKLY_REVIEW_TYPES).toEqual(["architecture", "design", "product", "audit"]);
  });

  it("GivenEachLiveWeeklyType_WhenItsProcedureIsLooked_ThenItAndItsSchemaShipAndTheSchemaHasNoQuote", () => {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../platform/procedures");
    for (const type of LIVE_WEEKLY_REVIEW_TYPES) {
      const step = WEEKLY_REVIEW_STEPS[type];
      expect(existsSync(join(dir, `${step}.md`)), step).toBe(true);
      const schema = readFileSync(join(dir, `${step}.schema.json`), "utf8");
      // The executor passes the schema on a shell-like line that refuses single quotes.
      expect(JSON.stringify(JSON.parse(schema)), step).not.toContain("'");
    }
  });

  it("GivenAnAuditFinding_WhenParsed_ThenItsAuditedTicketMustBeATicketKey", () => {
    const finding = { title: "t", severity: "high", evidence: "e", auditedTicket: "AI-12" };
    const out = (f: object) => ({ summary: "s", notApplicable: null, findings: [f] });
    expect(WeeklyReviewOutput.parse(out(finding)).findings[0]?.auditedTicket).toBe("AI-12");
    expect(WeeklyReviewOutput.safeParse(out({ ...finding, auditedTicket: "ai 12" })).success).toBe(
      false,
    );
    expect(
      systemReviewRunId({ kind: "weekly_review", week: "2026-12-21", runId: null }, "audit"),
    ).toBe("weekly-audit-2026-12-21");
  });

  it("GivenProposedLayers_WhenParsed_ThenOnlyPlainGlobsAndAOneLineMessagePass", () => {
    const layer = {
      files: ["src/domain/**"],
      forbid: ["src/adapters/**"],
      message: "domain sees ports only",
    };
    const out = (l: object) => ({
      summary: "s",
      notApplicable: null,
      findings: [],
      proposedLayers: [l],
    });
    expect(WeeklyReviewOutput.parse(out(layer)).proposedLayers).toEqual([layer]);
    for (const bad of [
      { ...layer, files: ['src/**"] }); process.exit(1); //'] },
      { ...layer, forbid: ["src/$(rm)/**"] },
      { ...layer, message: "line\nbreak" },
      { ...layer, message: 'a " quote' },
      { ...layer, files: [] },
      { ...layer, extra: "x" },
    ]) {
      expect(WeeklyReviewOutput.safeParse(out(bad)).success, JSON.stringify(bad)).toBe(false);
    }
    expect(
      WeeklyReviewOutput.safeParse({ summary: "s", findings: [], proposedLayers: [] }).success,
    ).toBe(false);
  });

  it("GivenAWeeklySource_WhenItsIdIsTaken_ThenItIsOnePerTypeAndWeek", () => {
    const source = { kind: "weekly_review" as const, week: "2026-12-07", runId: "r1" };
    expect(systemReviewRunId(source, "architecture")).toBe("weekly-architecture-2026-12-07");
    expect(systemReviewRunId({ ...source, runId: null }, "architecture")).toBe(
      "weekly-architecture-2026-12-07",
    );
  });

  it("GivenTooManyFindingsOrAnUnknownSeverity_WhenAWeeklyOutputIsParsed_ThenRejected", () => {
    const finding = { title: "t", severity: "low", evidence: "e" };
    const ok = { summary: "s", notApplicable: null, findings: [finding] };
    expect(WeeklyReviewOutput.safeParse(ok).success).toBe(true);
    expect(
      WeeklyReviewOutput.safeParse({ ...ok, findings: Array.from({ length: 21 }, () => finding) })
        .success,
    ).toBe(false);
    expect(
      WeeklyReviewOutput.safeParse({ ...ok, findings: [{ ...finding, severity: "urgent" }] })
        .success,
    ).toBe(false);
  });
});

describe("Reviews page contract", () => {
  it("GivenAPageWithWeeklySummaries_WhenParsed_ThenTheyAreDropped", () => {
    // AI-1536: an API revision from before the removal may still send them.
    const page = ProjectSystemReviews.parse({
      projectId: "p1",
      projectKey: "P",
      projectName: "Proj",
      types: [],
      summaries: [{ week: "2026-11-30", status: "done" }],
    });
    expect(page).not.toHaveProperty("summaries");
  });

  it("GivenAFinding_WhenAnchored_ThenTypeAndIdInTheAnchor", () => {
    expect(systemFindingAnchor("security", "R-AI-1")).toBe("finding-security-R-AI-1");
  });
});
