import { describe, expect, it } from "vitest";
import { CommitCheck } from "@andy/contracts";
import { TASK_EVALS_HOLD_PRS, reportOnly } from "./task-eval-report-only";

const base = {
  name: "task-evals" as const,
  title: "Score dropped",
  summary: "Pass rate fell 40 points.",
  detailsUrl: null,
};

describe("reportOnly (AI-1146)", () => {
  it("GivenEvalsDontHoldPrs_WhenRead_ThenTheSwitchIsOff", () => {
    expect(TASK_EVALS_HOLD_PRS).toBe(false);
  });

  it("GivenARunInProgress_WhenPosted_ThenItCompletesNeutralAndSaysTheResultFollows", () => {
    const check = reportOnly({
      ...base,
      title: "Eval run in progress",
      status: "in_progress",
      conclusion: null,
    });
    expect(CommitCheck.safeParse(check).success).toBe(true);
    expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
    expect(check.title).toBe("Eval run in progress (not holding this PR)");
    expect(check.summary).toContain("The result replaces this check when the run ends.");
  });

  it("GivenAFailedResult_WhenPosted_ThenItIsNeutralWithItsTextKept", () => {
    const check = reportOnly({ ...base, status: "completed", conclusion: "failure" });
    expect(CommitCheck.safeParse(check).success).toBe(true);
    expect(check).toMatchObject({
      conclusion: "neutral",
      title: "Score dropped (not holding this PR)",
    });
    expect(check.summary).toContain("Pass rate fell 40 points.");
  });

  it("GivenSuccessOrNeutral_WhenPosted_ThenItIsUnchanged", () => {
    const ok = {
      ...base,
      title: "Passed: 80% of cases",
      status: "completed" as const,
      conclusion: "success" as const,
    };
    const skip = { ...ok, conclusion: "neutral" as const };
    expect(reportOnly(ok)).toEqual(ok);
    expect(reportOnly(skip)).toEqual(skip);
  });

  it("GivenALongTitleAndSummary_WhenPosted_ThenTheyStayWithinTheCheckLimits", () => {
    const check = reportOnly({
      ...base,
      title: "t".repeat(200),
      summary: "s".repeat(4000),
      status: "completed",
      conclusion: "failure",
    });
    expect(CommitCheck.safeParse(check).success).toBe(true);
  });
});
