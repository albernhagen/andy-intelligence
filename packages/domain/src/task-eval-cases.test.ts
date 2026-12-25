import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TASK_EVAL_LIMITS } from "@andy/contracts";
import { TASK_EVAL_CASES_DIR, parseCase } from "./task-eval-case-files";

/**
 * AI-702: the task eval set in `platform/evals/tasks/`, as Andy chose it (Dec 9, "tiny"): 3 builds,
 * 1 refine and 1 fix; AI-1136 added 4 reviews (a planted finding and a clean diff for each of the
 * adversarial and security reviews). Each is a file the control plane can read as written.
 */

const dir = join(__dirname, "../../..", TASK_EVAL_CASES_DIR);
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
const loaded = files.map((f) =>
  parseCase(f.slice(0, -".json".length), readFileSync(join(dir, f), "utf8")),
);

describe("the task eval cases (AI-702)", () => {
  it("GivenTheCaseFiles_WhenRead_ThenEachParsesAsItsOwnFileName", () => {
    for (const c of loaded) expect(c, c.id).toHaveProperty("case");
  });

  it("GivenTheCaseFiles_WhenCounted_ThenOneRunTakesThemAllInTheChosenMix", () => {
    expect(loaded).toHaveLength(TASK_EVAL_LIMITS.casesPerRun);
    const steps = loaded.map((c) => ("case" in c ? c.case.step : "bad")).sort();
    expect(steps).toEqual([
      "build",
      "build",
      "build",
      "fix",
      "refine",
      "review",
      "review",
      "review",
      "review",
    ]);
  });

  it("GivenABuildOrFixCase_WhenRead_ThenItHasCriteriaOrALogToGradeAgainst", () => {
    for (const c of loaded) {
      if (!("case" in c)) continue;
      if (c.case.step === "build") {
        // AI-1154: hidden tests are optional (a fix's own tests may name functions only it
        // added); the judge marks the criteria.
        expect(c.case.ticket.acceptanceCriteria.length, c.id).toBeGreaterThan(0);
      }
      if (c.case.step === "fix") expect(c.case.fix?.failedChecks[0]?.log, c.id).not.toBe("");
    }
  });

  it("GivenTheReviewCases_WhenRead_ThenEachAgentHasAPlantedFindingAndACleanDiff (AI-1136)", () => {
    const reviews = loaded.flatMap((c) => ("case" in c && c.case.review ? [c.case] : []));
    for (const agent of ["adversarial-review", "security-review"]) {
      const mine = reviews.filter((c) => c.review?.agent === agent);
      const checks = mine.map((c) => c.review?.expect.map((e) => e.check).join(","));
      expect(
        checks.some((k) => k?.includes("no-finding")),
        agent,
      ).toBe(true);
      expect(
        checks.some((k) => k?.startsWith("finding")),
        agent,
      ).toBe(true);
    }
    // The prompt shows the title: it must not give the planted finding away.
    for (const c of reviews) expect(c.ticket.title.toLowerCase(), c.id).not.toMatch(/plant|demo/);
  });

  it("GivenABuildOrFixCase_WhenRead_ThenItNamesChecksScopedToItsChange (AI-1154)", () => {
    for (const c of loaded) {
      if (!("case" in c) || c.case.step === "refine" || c.case.step === "review") continue;
      expect(c.case.checks?.length, c.id).toBeGreaterThan(0);
      expect(c.case.checks, c.id).not.toContain("pnpm run --if-present test");
    }
  });
});
