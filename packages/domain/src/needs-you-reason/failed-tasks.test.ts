import { describe, expect, it } from "vitest";
import type { Run, RunNeedsYouReason } from "@andy/contracts";
import { FailureCause } from "@andy/contracts";
import { needsYouAction, needsYouLinks } from "./action";
import { adviceLine, needsYouAdvice } from "./advice";
import { FAILURE_CAUSE_LABEL, failureReason, needsYouReasonOf, RUN_RESTART } from "./failed-tasks";
import { AT, reason } from "./testlib";

describe("needsYouAdvice for a failed task", () => {
  it("AI-1003: a protected-path refusal says to leave the path out, not to start again", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({
        failure: {
          cause: "result_rejected",
          evidence: ".github/workflows/ci.yml: protected (.github/**)",
          platform: false,
        },
      }),
    })!;
    expect(advice.nextStep).toContain("Leave the protected path out");
  });

  it("GivenATicketAFailedTaskFlagged_WhenAdvised_ThenTheReasonAndARestart", () => {
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(advice).toMatchObject({
      platform: false,
      headline: "The build task failed",
      reason: "Agent stopped: error_max_turns",
      nextStep: "Check the task's log, then start the build task again.",
      runId: "run-1",
      logUrl: "https://github.com/o/r/actions/runs/1",
    });
    expect(adviceLine(advice)).toBe("The build task failed: Agent stopped: error_max_turns");
  });

  it("GivenThePlatformFailedBeforeTheAgentRan_WhenAdvised_ThenItSaysARestartWontHelp", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "platform_failed", reason: "The sandbox check failed" }),
    })!;
    expect(advice.platform).toBe(true);
    expect(advice.headline).toBe("The platform failed before the build agent ran");
    expect(advice.nextStep).toMatch(/^Not your ticket's fault: the platform needs a fix, /);
    // AI-952: the words name the button that gets the platform fixed.
    expect(advice.nextStep).toMatch(/Have the platform fix it files a fix ticket/);
  });

  it("GivenALostLocalTaskFromBefore_WhenAdvised_ThenARestartOnActions", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "task_lost", reason: "" }),
    })!;
    expect(adviceLine(advice)).toBe("The local build task was lost");
    expect(advice.nextStep).toMatch(/runs on GitHub Actions now/);
  });
});

describe("failureReason", () => {
  it("GivenALongReport_WhenCut_ThenItsFirstLineWithinTheStoredLength", () => {
    expect(failureReason("\n  first line \nsecond")).toBe("first line");
    expect(failureReason(null)).toBe("");
    const cut = failureReason("x".repeat(400));
    expect(cut).toHaveLength(300);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("needsYouReasonOf", () => {
  const run = (executorRun?: string) =>
    ({ id: "run-1", step: "build", links: { executorRun } }) as Pick<Run, "id" | "step" | "links">;

  it("GivenARunWithALog_WhenStored_ThenItsHttpsLogLink", () => {
    expect(needsYouReasonOf(run("https://x.test/log"), "task_failed", "why", new Date(AT))).toEqual(
      reason({ reason: "why", logUrl: "https://x.test/log" }),
    );
  });

  const fix = (extra: Partial<Run>) =>
    ({
      id: "run-1",
      step: "fix",
      links: {},
      fixRun: {
        pullRequest: "https://github.com/o/r/pull/7",
        number: 7,
        checks: ["adversarial-review", "security-review"],
        reason: null,
      },
      ...extra,
    }) as unknown as Pick<Run, "id" | "step" | "links" | "fixRun" | "failure">;

  it("GivenAFixWithAClassifiedFailure_WhenStored_ThenTheCausesWordsNotTheSummary", () => {
    const failure = {
      cause: "turn_limit",
      evidence: "used all 40 turns",
      platform: false,
    } as const;
    const r = needsYouReasonOf(
      fix({ failure }),
      "task_failed",
      "I answered the findings.",
      new Date(AT),
    );
    expect(r.reason).toBe("used all 40 turns");
  });

  it("GivenAFixLeavingReviewFindingsOpen_WhenStored_ThenCountAndPrLink", () => {
    const r = needsYouReasonOf(fix({}), "task_failed", "I answered the findings.", new Date(AT));
    expect(r.reason).toContain("2 failing review checks");
    expect(r.reason).toContain("https://github.com/o/r/pull/7");
  });

  it("GivenAFixWithItsOwnReason_WhenStored_ThenThatReasonNotTheReviewCount", () => {
    const f = fix({
      fixRun: {
        pullRequest: "https://github.com/o/r/pull/7",
        number: 7,
        checks: ["adversarial-review"],
        outcome: "not_fixed",
        reason: "cannot push: branch protected",
      } as unknown as Run["fixRun"],
    });
    expect(needsYouReasonOf(f, "task_failed", "summary line", new Date(AT)).reason).toBe(
      "cannot push: branch protected",
    );
  });

  it("GivenAFixWithNoCauseOrOpenReview_WhenStored_ThenTheFirstLine", () => {
    const f = fix({ fixRun: { number: 7, checks: ["ci"], reason: null } as Run["fixRun"] });
    expect(needsYouReasonOf(f, "task_failed", "first\nsecond", new Date(AT)).reason).toBe("first");
  });

  it("GivenNoLogOrANonHttpsOne_WhenStored_ThenNoLink", () => {
    expect(needsYouReasonOf(run(), "task_failed", "why", new Date(AT)).logUrl).toBeNull();
    expect(
      needsYouReasonOf(run("http://x.test/log"), "task_failed", "why", new Date(AT)).logUrl,
    ).toBeNull();
  });
});

describe("failure causes (AI-653)", () => {
  const failed = (cause: FailureCause, platform = false) =>
    reason({ failure: { cause, evidence: "the line", platform } });

  it("GivenEveryCause_WhenAdvised_ThenItHasALabelAndAHeadlineNamingTheStep", () => {
    for (const cause of FailureCause.options) {
      expect(FAILURE_CAUSE_LABEL[cause]).not.toBe("");
      const advice = needsYouAdvice({ needsAttention: true, needsYouReason: failed(cause) })!;
      expect(advice.failure?.cause).toBe(cause);
      expect(advice.headline).toMatch(/build/);
    }
  });

  it("GivenAPlatformCauseStoredAsTaskFailed_WhenAdvised_ThenNoRestartIsOffered", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: failed("sandbox_blocked", true),
    })!;
    expect(advice).toMatchObject({
      platform: true,
      headline: "The sandbox blocked the build task",
    });
    expect(advice.nextStep).toMatch(/^Not your ticket's fault/);
    expect(needsYouAction(advice, null)).toEqual({
      kind: "platform_fix",
      label: "Have the platform fix it",
    });
  });

  it("GivenAPlatformSetupFailure_WhenAdvised_ThenItNamesTheLogStepAndOffersNoRestart (AI-713)", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: failed("setup_failed", true),
    })!;
    expect(advice.platform).toBe(true);
    expect(advice.nextStep).toMatch(/^Not your ticket's fault/);
    expect(advice.nextStep).toMatch(/first red step/);
    expect(advice.nextStep).not.toMatch(/start the build task again/);
    expect(needsYouAction(advice, null)).toMatchObject({ kind: "platform_fix" });
  });

  it("GivenATicketCause_WhenAdvised_ThenItsOwnNextStepAndARestart", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: failed("checks_failed"),
    })!;
    expect(advice.headline).toBe("The project's checks fail on the build task's code");
    expect(advice.nextStep).toMatch(/failing check/);
    expect(needsYouAction(advice, null)).toMatchObject({ kind: "start", step: "build" });
  });

  it("GivenAnUnknownCauseOrAnOlderReason_WhenAdvised_ThenTheKindsOwnWords", () => {
    for (const r of [failed("unknown"), reason()]) {
      expect(needsYouAdvice({ needsAttention: true, needsYouReason: r })).toMatchObject({
        headline: "The build task failed",
        nextStep: "Check the task's log, then start the build task again.",
      });
    }
  });

  it("GivenARunWithAPlatformCause_WhenStored_ThenItsKindIsPlatformFailedWithTheCause", () => {
    const failure = { cause: "executor_limit" as const, evidence: "the cap is 5", platform: true };
    const stored = needsYouReasonOf(
      { id: "run-1", step: "build", links: {}, failure },
      "task_failed",
      "the cap is 5",
      new Date(AT),
    );
    expect(stored).toMatchObject({ kind: "platform_failed", failure });
    // A lost runner keeps its own kind.
    expect(
      needsYouReasonOf(
        { id: "r", step: "build", links: {}, failure },
        "task_lost",
        "",
        new Date(AT),
      ).kind,
    ).toBe("task_lost");
  });
});

describe("needsYouAction for a failed task (AI-533)", () => {
  it("AI-1003: a protected-path refusal leads with the task page, not a restart", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({
        failure: {
          cause: "result_rejected",
          evidence: ".github/workflows/ci.yml: protected (.github/**)",
          platform: false,
        },
      }),
    })!;
    expect(needsYouAction(advice, null)).toMatchObject({ kind: "task", runId: "run-1" });
  });

  it("GivenAFailedTask_WhenActed_ThenARestartAndAPlatformFailureFixesThePlatform", () => {
    const failed = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(needsYouAction(failed, null)).toEqual({
      kind: "start",
      step: "build",
      label: "Start build task again",
    });
    const platform = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "platform_failed" }),
    })!;
    // AI-952: a restart repeats, so the action files a platform fix; the log stays a link.
    expect(needsYouAction(platform, null)).toEqual({
      kind: "platform_fix",
      label: "Have the platform fix it",
    });
    expect(needsYouLinks(platform, null)).toContainEqual({
      label: "Task log",
      url: "https://github.com/o/r/actions/runs/1",
    });
  });

  it("GivenEveryFailedTaskKind_WhenActed_ThenARestartOnlyWhereItCanHelp", () => {
    for (const kind of Object.keys(RUN_RESTART) as RunNeedsYouReason["kind"][]) {
      const action = needsYouAction(
        needsYouAdvice({ needsAttention: true, needsYouReason: reason({ kind }) })!,
        null,
      );
      expect(action, kind).not.toBeNull();
      if (RUN_RESTART[kind] === "repeats") expect(action?.kind, kind).not.toBe("start");
    }
  });

  it("GivenAFailedTaskWithAStepThatCantStart_WhenActed_ThenItsTaskPage", () => {
    const verify = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ step: "verify" }),
    })!;
    expect(needsYouAction(verify, null)).toMatchObject({ kind: "task", runId: "run-1" });
  });

  it("GivenAFailedLegacyPlanTask_WhenActed_ThenItOffersTheBuild", () => {
    // AI-769: the plan step is gone; its ticket is settled by starting the build.
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ step: "plan" }),
    })!;
    expect(needsYouAction(advice, null)).toEqual({
      kind: "start",
      step: "build",
      label: "Start build task",
    });
  });
});
