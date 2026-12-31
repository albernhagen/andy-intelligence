import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { systemReviewRun, systemReviewSummary } from "../testing/system-review-store";
import {
  LIVE_WEEKLY_REVIEW_TYPES,
  ProjectSystemReviews,
  SystemReviewSummary,
  SystemReviewSummaryOutput,
  systemFindingAnchor,
  systemReviewSummaryJsonSchema,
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

describe("weekly summary (AI-593)", () => {
  it("GivenAStoredSummary_WhenParsed_ThenAccepted", () => {
    expect(SystemReviewSummary.parse(systemReviewSummary())).toEqual(systemReviewSummary());
  });

  it("GivenASummaryStoredBeforeGrowthLines_WhenParsed_ThenEmptyLinesAndNoCost", () => {
    // AI-1361: a summary written before product, architecture, notes and cost existed.
    const { product, architecture, notes, cost, ...old } = systemReviewSummary();
    void [product, architecture, notes, cost];
    expect(SystemReviewSummary.parse(old)).toMatchObject({
      product: [],
      architecture: [],
      notes: null,
      cost: null,
    });
  });

  it("GivenAGrowthLineWithAModelLink_WhenParsed_ThenRefsAreTheOnlyLinks", () => {
    const base = { health: "good", headline: "h", overview: "o", changed: [], risks: [] };
    const ok = SystemReviewSummaryOutput.safeParse({
      ...base,
      nextTickets: [],
      product: [{ text: "You can export.", refs: ["N1"] }],
    });
    expect(ok.success && ok.data.architecture).toEqual([]);
    const bad = SystemReviewSummaryOutput.safeParse({
      ...base,
      nextTickets: [],
      product: [{ text: "x", refs: ["https://evil.example"] }],
    });
    expect(bad.success).toBe(false);
  });

  it("GivenAPageStoredBeforeSummaries_WhenParsed_ThenNoSummaries", () => {
    const page = ProjectSystemReviews.parse({
      projectId: "p1",
      projectKey: "P",
      projectName: "Proj",
      types: [],
    });
    expect(page.summaries).toEqual([]);
  });

  it("GivenModelOutput_WhenChecked_ThenRefsOnlyAndTextCapped", () => {
    const ok = {
      health: "good",
      headline: "Fine.",
      overview: "All pass.",
      changed: [],
      risks: [{ ref: "F1", why: "Matters." }],
      nextTickets: [],
    };
    expect(SystemReviewSummaryOutput.safeParse(ok).success).toBe(true);
    const link = { ...ok, risks: [{ ref: "https://evil.example", why: "x" }] };
    expect(SystemReviewSummaryOutput.safeParse(link).success).toBe(false);
    expect(SystemReviewSummaryOutput.safeParse({ ...ok, headline: "x".repeat(201) }).success).toBe(
      false,
    );
  });

  it("GivenTheOutputSchema_WhenBuilt_ThenAPlainJsonSchemaObject", () => {
    const schema = systemReviewSummaryJsonSchema();
    expect(schema.type).toBe("object");
    expect(schema).not.toHaveProperty("$schema");
  });

  it("GivenAFinding_WhenAnchored_ThenTypeAndIdInTheAnchor", () => {
    expect(systemFindingAnchor("security", "R-AI-1")).toBe("finding-security-R-AI-1");
  });
});
