import { describe, expect, it } from "vitest";
import { CommitCheck } from "@andy/contracts";
import { TASK_EVALS_HOLD_PRS, holding, reportOnly, reportingOnly } from "./task-eval-report-only";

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

  it("GivenAHoldingCheck_WhenPosted_ThenItKeepsItsRealState (AI-1120)", () => {
    const failed = { ...base, status: "completed" as const, conclusion: "failure" as const };
    expect(reportOnly(holding(failed))).toMatchObject({ conclusion: "failure", title: base.title });
    const running = { ...base, status: "in_progress" as const, conclusion: null };
    expect(reportOnly(holding(running))).toMatchObject({ status: "in_progress" });
    expect(CommitCheck.safeParse(holding(failed)).data).toEqual(failed);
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

describe("reportingOnly (AI-1146)", () => {
  const check = {
    name: "task-evals" as const,
    title: "Score dropped",
    summary: "Pass rate fell.",
    detailsUrl: null,
    status: "completed" as const,
    conclusion: "failure" as const,
  };
  class Host {
    posted: CommitCheck[] = [];
    readonly repo = "a/b";
    async postCheck(_repo: string, _sha: string, c: CommitCheck) {
      this.posted.push(c);
      return true;
    }
    name() {
      return this.repo;
    }
  }

  it("GivenHoldingOff_WhenACheckIsPosted_ThenItIsReportOnlyAndOtherCallsPassThrough", async () => {
    const host = new Host();
    const wrapped = reportingOnly(host, false);
    await wrapped.postCheck("a/b", "s", check);
    expect(host.posted[0]).toMatchObject({ conclusion: "neutral" });
    expect(wrapped.name()).toBe("a/b");
  });

  it("GivenHoldingOn_WhenWrapped_ThenTheHostIsUnchanged", () => {
    const host = new Host();
    expect(reportingOnly(host, true)).toBe(host);
  });
});
