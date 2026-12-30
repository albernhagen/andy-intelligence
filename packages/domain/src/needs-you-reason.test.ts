import type { RunNeedsYouReason, Run, TicketEvent } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  FailureCause,
  InMemoryWorkTracker,
  NeedsYouCause,
  NEEDS_YOU_NOTE_MAX,
  StartRefusal,
} from "@andy/contracts";
import {
  adviceLine,
  CAUSE_RULES,
  FAILURE_CAUSE_LABEL,
  failureReason,
  flagForAndy,
  needsYouAction,
  needsYouAdvice,
  needsYouLinks,
  needsYouReasonOf,
  questionsFlag,
  RUN_RESTART,
  systemReasonOf,
  taskLinkLabel,
  deployRunOf,
} from "./needs-you-reason";
import { linkedPullRequest } from "./linked-pull-request";
import { CAUSE_ADVICE } from "./needs-you-advice";
import { START_REFUSAL_RULES } from "./start-refusal";

const AT = "2026-12-01T05:00:00.000Z";
const reason = (over: Partial<RunNeedsYouReason> = {}): RunNeedsYouReason => ({
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "Agent stopped: error_max_turns",
  logUrl: "https://github.com/o/r/actions/runs/1",
  at: AT,
  ...over,
});

describe("needsYouAdvice", () => {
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

  it("GivenASystemFlag_WhenAdvised_ThenItsHeadlineNoteAndNextStep", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: systemReasonOf(
        "fix_cap",
        "Needs you: checks still fail on PR #9.",
        new Date(AT),
      ),
    })!;
    expect(advice).toMatchObject({
      kind: "system",
      cause: "fix_cap",
      headline: "Fix tasks are used up for this PR",
      reason: "checks still fail on PR #9.",
      // AI-866: the fresh build leads.
      nextStep: expect.stringMatching(/^Close the PR and build fresh: one new build starts/),
      move: null,
      runId: null,
    });
    expect(adviceLine(advice)).toBe("Fix tasks are used up for this PR");
  });

  it("GivenAStoppedUpdateFromMain_WhenAdvised_ThenItsActionOpensThePr", () => {
    // AI-715: the conflict is settled on the PR's branch; a restart can't help.
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: systemReasonOf(
        "sync_stopped",
        "Update from main stopped on PR #9 (a conflict it couldn't resolve). Files: a.ts.",
        new Date(AT),
        { id: "r1", step: "sync" },
      ),
    })!;
    expect(advice).toMatchObject({ cause: "sync_stopped", move: null, runId: "r1" });
    expect(advice.nextStep).toMatch(/merge main into its branch/);
    expect(needsYouAction(advice, { number: 9, url: "https://github.com/a/b/pull/9" })).toEqual({
      kind: "link",
      label: "Open PR #9",
      url: "https://github.com/a/b/pull/9",
    });
  });

  it("GivenASystemFlagAboutATask_WhenAdvised_ThenTheTaskByItsStepNotItsId", () => {
    const stored = systemReasonOf(
      "verify_failed",
      "The post-deploy check failed it: its report is on the timeline.",
      new Date(AT),
      { id: "SyfEtQsyrFRlqWEk1NZ8", step: "verify" },
    );
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: stored })!;
    expect(advice).toMatchObject({ step: "verify", runId: "SyfEtQsyrFRlqWEk1NZ8" });
    expect(`${advice.headline} ${advice.reason}`).not.toContain("SyfEtQsyrFRlqWEk1NZ8");
  });

  it("GivenAStuckVerifyingTicketWithNoStoredReason_WhenAdvised_ThenItSaysWhyAndOffersDone", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: null,
      stage: "verifying",
    })!;
    // Flagged by hand or before ADR-0189: no claim about how long it has waited.
    expect(advice).toMatchObject({
      headline: "Flagged for you while in Post-deploy check",
      move: "done",
      reason: "",
    });
    expect(advice.nextStep).toMatch(/move the ticket to Done/);
  });

  it("GivenEveryCause_WhenAdvised_ThenEachHasAHeadlineAndANextStep", () => {
    // ADR-0189 (Andy, 2026-12-02): nothing flags Andy without a why and a next step.
    for (const cause of NeedsYouCause.options) {
      expect(CAUSE_ADVICE[cause].headline.length).toBeGreaterThan(0);
      expect(CAUSE_ADVICE[cause].nextStep).toMatch(/\.$/);
    }
  });

  it("GivenNoStoredReasonOrAClearedFlag_WhenAdvised_ThenNull", () => {
    expect(needsYouAdvice({ needsAttention: true, needsYouReason: null })).toBeNull();
    expect(needsYouAdvice({ needsAttention: false, needsYouReason: reason() })).toBeNull();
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

describe("systemReasonOf", () => {
  it("GivenALongNoteWithANeedsYouPrefix_WhenStored_ThenThePrefixGoesAndItIsCut", () => {
    const r = systemReasonOf("sync_cap", `Needs you: ${"x".repeat(900)}`, new Date(AT));
    expect(r.note.startsWith("x")).toBe(true);
    expect(r.note).toHaveLength(NEEDS_YOU_NOTE_MAX);
    expect(r.note.endsWith("…")).toBe(true);
  });

  it("GivenAnEmptyNote_WhenStored_ThenTheHeadlineStandsIn", () => {
    expect(systemReasonOf("todo", "  ", new Date(AT)).note).toBe("A step for you");
  });
});

describe("questionsFlag", () => {
  it("GivenWaitingOrNot_WhenBuilt_ThenFlaggedWithTheQuestionsOrCleared", () => {
    expect(questionsFlag(true, new Date(AT))).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "questions" },
    });
    expect(questionsFlag(false, new Date(AT))).toEqual({ needsAttention: false });
  });
});

describe("flagForAndy", () => {
  it("GivenATicket_WhenFlagged_ThenTheNoteIsOnTheTimelineAndStoredBesideTheFlag", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    const t = await tracker.createTicket(project.id, { title: "x" }, "andy");
    await flagForAndy(tracker, t, "epic_sync", "Couldn't sync the epic.", new Date(AT));
    const flagged = await tracker.getTicket(project.id, t.id);
    expect(flagged).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "epic_sync", note: "Couldn't sync the epic." },
    });
    const events = await tracker.listEvents(project.id, t.id);
    expect(events.some((e) => e.kind === "comment" && e.body === "Couldn't sync the epic.")).toBe(
      true,
    );
  });
});

describe("needsYouLinks (AI-505)", () => {
  const PR = { number: 551, url: "https://github.com/o/r/pull/551" };
  const flagged = (cause: NeedsYouCause) =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note: "n", at: AT },
    })!;

  it("GivenACauseOnThePr_WhenLinked_ThenThePrLeads", () => {
    expect(needsYouLinks(flagged("merge_failed"), PR)).toEqual([
      { label: "Open PR #551", url: PR.url },
    ]);
  });

  it("GivenACauseOffThePr_WhenLinked_ThenNoPrLink", () => {
    expect(needsYouLinks(flagged("not_ready"), PR)).toEqual([]);
  });

  it("GivenAFailedTask_WhenLinked_ThenItsLog", () => {
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(needsYouLinks(advice, PR)).toEqual([
      { label: "Task log", url: "https://github.com/o/r/actions/runs/1" },
    ]);
  });
});

describe("needsYouAction (AI-533)", () => {
  const PR = { number: 551, url: "https://github.com/o/r/pull/551" };
  const flagged = (cause: NeedsYouCause, note = "n") =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note, at: AT },
    })!;

  it("GivenEveryCauseButQuestions_WhenAPrIsKnown_ThenEachHasOnePrimaryAction", () => {
    for (const cause of NeedsYouCause.options) {
      const action = needsYouAction(flagged(cause), PR);
      if (cause === "questions") expect(action).toBeNull();
      else expect(action?.label.length, cause).toBeGreaterThan(0);
    }
  });

  it("GivenVerifyFailed_WhenAdvised_ThenAFixBuildAndALinkToTheVerifyReport", () => {
    const advice = flagged(
      "verify_failed",
      "Verify task run-77 failed it: its report is on the timeline.",
    );
    expect(needsYouAction(advice, null)).toEqual({
      kind: "start",
      step: "build",
      label: "Start a fix build",
    });
    expect(advice.runId).toBe("run-77");
    expect(taskLinkLabel(advice)).toBe("Open the post-deploy check's report");
  });

  it("GivenVerifyFailedByAHandMove_WhenAdvised_ThenNoReportLink", () => {
    expect(flagged("verify_failed", "Sent back from Verifying.").runId).toBeNull();
  });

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

  it("GivenACauseOnThePr_WhenActed_ThenItOpensThePrOrNothingWithoutOne", () => {
    expect(needsYouAction(flagged("merge_hold"), PR)).toEqual({
      kind: "link",
      label: "Open PR #551",
      url: PR.url,
    });
    expect(needsYouAction(flagged("merge_hold"), null)).toBeNull();
  });

  // The guard (AI-656): a Needs-you box never leads with a dead end.
  it("GivenEveryCause_WhenActed_ThenAnActionThatCanSettleItAndNoRestartThatRepeats", () => {
    for (const cause of NeedsYouCause.options) {
      const rule = CAUSE_RULES[cause];
      const action = needsYouAction(flagged(cause), PR);
      if (rule.action.kind === "ask") {
        expect(action, cause).toBeNull();
        continue;
      }
      expect(action, `${cause} has no action`).not.toBeNull();
      expect(action?.label.length, cause).toBeGreaterThan(0);
      if (rule.restart === "repeats") expect(action?.kind, `${cause} repeats`).not.toBe("start");
      if (action?.kind === "start") expect(rule.restart, cause).not.toBe("none");
      if (action?.kind === "link") expect(action.url, cause).toMatch(/^https:\/\//);
    }
  });

  // AI-868: the guard, per stored refusal of a task that couldn't start.
  it("GivenEveryStartRefusal_WhenActed_ThenItsOwnActionAndNoRestartThatRepeats", () => {
    const expected: Record<StartRefusal, unknown> = {
      routing: { kind: "settings", label: "Open model settings", section: "models" },
      model_pin: { kind: "fields", label: "Change the model pin" },
      cap: { kind: "start", step: "refine", label: "Start refine task again" },
      builds_off: { kind: "settings", label: "Turn on builds", section: "automation" },
      dispatch: { kind: "start", step: "refine", label: "Start refine task again" },
    };
    for (const refusedBy of StartRefusal.options) {
      const advice = needsYouAdvice({
        needsAttention: true,
        needsYouReason: {
          kind: "system",
          cause: "start_failed",
          note: "Couldn't start.",
          at: AT,
          start: { refusedBy, step: "refine" },
        },
      })!;
      const action = needsYouAction(advice, PR);
      expect(action, refusedBy).toEqual(expected[refusedBy]);
      const rule = START_REFUSAL_RULES[refusedBy];
      if (rule.restart === "repeats") expect(action?.kind, refusedBy).not.toBe("start");
      expect(advice.nextStep, refusedBy).toBe(rule.nextStep);
    }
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

  it("GivenRefineHasNothingLeftToAskOrHitItsCap_WhenActed_ThenRefineWithClaudeNotAnotherRun", () => {
    for (const cause of ["not_ready", "refine_cap"] as const) {
      expect(needsYouAction(flagged(cause), null), cause).toEqual({
        kind: "refine_chat",
        label: "Refine with Claude",
      });
    }
  });

  it("GivenAnEpicRefineHasNothingLeftToAsk_WhenActed_ThenItsFieldsNotAChatItDoesntHave", () => {
    for (const cause of ["not_ready", "refine_cap"] as const) {
      const epic = needsYouAdvice({
        needsAttention: true,
        needsYouReason: { kind: "system", cause, note: "n", at: AT },
        type: "epic",
      })!;
      expect(needsYouAction(epic, null), cause).toEqual({
        kind: "fields",
        label: "Fill the missing fields",
      });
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

  it("GivenOtherCauses_WhenActed_ThenMoveSettingsOrRecompute", () => {
    expect(needsYouAction(flagged("verify_cap"), null)).toMatchObject({ kind: "move", to: "done" });
    expect(needsYouAction(flagged("todo"), null)).toMatchObject({ kind: "move", to: "done" });
    expect(needsYouAction(flagged("start_failed"), null)).toMatchObject({
      kind: "settings",
      section: "models",
    });
    expect(needsYouAction(flagged("epic_sync"), null)).toEqual({
      kind: "recompute_epic",
      label: "Recompute the epic's stage",
    });
    // Old plan flags (history only, AI-769) now offer a build.
    expect(needsYouAction(flagged("plan_rejected"), null)).toMatchObject({ step: "build" });
  });
});

describe("epic_sync's action (AI-865)", () => {
  it("GivenAnEpicSyncFlag_WhenItsRuleIsRead_ThenAWebButtonAndNoRunbookLink", () => {
    const rule = CAUSE_RULES.epic_sync.action;
    expect(rule.kind).toBe("recompute_epic");
    expect(JSON.stringify(rule)).not.toMatch(/runbook|https:/i);
    const advice = needsYouAdvice({
      needsAttention: true,
      type: "epic",
      needsYouReason: { kind: "system", cause: "epic_sync", note: "x", at: AT },
    })!;
    expect(advice.nextStep).not.toMatch(/runbook|gcloud/i);
    expect(needsYouLinks(advice, null)).toEqual([]);
  });
});

describe("linkedPullRequest (AI-505)", () => {
  const link = (url: string, state = "open", number = 7) =>
    ({ kind: "pr_linked", data: { number, url, state } }) as unknown as TicketEvent;

  it("GivenTwoLinks_WhenRead_ThenTheNewestInAnyState", () => {
    const events = [
      link("https://github.com/o/r/pull/7"),
      link("https://github.com/O/R/pull/8", "closed", 8),
    ];
    expect(linkedPullRequest(events, ["o/r"])).toEqual({
      number: 8,
      url: "https://github.com/O/R/pull/8",
      state: "closed",
    });
  });

  it("GivenALinkOutsideTheProjectsRepos_WhenRead_ThenNull", () => {
    expect(linkedPullRequest([link("https://github.com/x/y/pull/7")], ["o/r"])).toBeNull();
    expect(linkedPullRequest([link("https://evil.example/o/r/pull/7")], ["o/r"])).toBeNull();
    expect(linkedPullRequest([], ["o/r"])).toBeNull();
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

describe("not_ready points at its held questions (AI-1000)", () => {
  const heldGap = (id: string, answer: string | null = "Refuse on configured projects") => ({
    id,
    text: "Guard: refuse on configured projects.",
    question: "Should the tool refuse, or read the config?",
    options: [],
    cost: "direction" as const,
    confidence: "unsure" as const,
    demotedBy: "daily_cap" as const,
    runId: "r1",
    status: "assumed" as const,
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: AT,
    context: null,
    choices: [],
    recommendation: answer === null ? null : { answer, reason: "No new credential." },
  });
  const ready = {
    type: "feature" as const,
    body: "Why.",
    acceptanceCriteria: ["WHEN x the tool shall refuse"],
    size: "M" as const,
    sizeReason: "Small guard.",
  };
  const notReady = (
    fields: Partial<typeof ready> | { sizeReason: null },
    held: ReturnType<typeof heldGap>[],
  ) =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "not_ready", note: "n", at: AT },
      ...ready,
      ...fields,
      refineAssumptions: held,
    })!;

  it("GivenOnlyHeldQuestionsMissing_WhenActed_ThenAcceptTheRecommendationNotTheChat", () => {
    const advice = notReady({}, [heldGap("a1")]);
    expect(advice.heldOnly).toBe(true);
    expect(advice.headline).toBe("A held question keeps it out of Ready");
    expect(advice.nextStep).toContain("Accept the recommended answer");
    expect(advice.held).toEqual([
      {
        id: "a1",
        question: "Should the tool refuse, or read the config?",
        recommendation: "Refuse on configured projects",
      },
    ]);
    expect(needsYouAction(advice, null)).toEqual({
      kind: "accept_assumption",
      label: "Accept the recommendation",
      assumptionId: "a1",
    });
  });

  // AI-1008: the status line no longer names the cap (ADR-0087), so the box does.
  it("GivenAHeldQuestion_WhenAdvised_ThenTheBoxNamesTheCapThatHoldsIt", () => {
    expect(notReady({}, [heldGap("a1")]).nextStep).toContain(
      "Held by the project's daily question cap: it is asked when the cap allows.",
    );
    const perTicket = { ...heldGap("a1"), demotedBy: "ticket_cap" as never };
    expect(notReady({}, [perTicket]).nextStep).toContain(
      "Held by the limit of questions per ticket: it is asked when the cap allows.",
    );
  });

  it("GivenAHeldQuestionWithNoRecommendation_WhenListed_ThenTheAssumptionIsWhatAcceptKeeps", () => {
    expect(notReady({}, [heldGap("a1", null)]).held[0]?.recommendation).toBe(
      "Guard: refuse on configured projects.",
    );
  });

  it("GivenOnlyFieldsMissing_WhenActed_ThenRefineWithClaude", () => {
    const advice = notReady({ sizeReason: null }, []);
    expect(advice.held).toEqual([]);
    expect(needsYouAction(advice, null)).toEqual({
      kind: "refine_chat",
      label: "Refine with Claude",
    });
  });

  it("GivenFieldsAndAHeldQuestionMissing_WhenActed_ThenRefineWithClaudeAndTheHeldQuestionListed", () => {
    const advice = notReady({ acceptanceCriteria: [] }, [heldGap("a1"), heldGap("a2")]);
    expect(advice.heldOnly).toBe(false);
    expect(advice.held.map((h) => h.id)).toEqual(["a1", "a2"]);
    expect(advice.nextStep).toContain("The 2 held questions below also need accepting or asking");
    expect(advice.nextStep).toContain(
      "Held by the project's daily question cap: each is asked when the cap allows.",
    );
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenAnAcceptedOrReversibleGap_WhenAdvised_ThenNothingHeld", () => {
    const advice = notReady({}, [
      { ...heldGap("a1"), status: "accepted" as never },
      { ...heldGap("a2"), cost: "reversible" as never },
    ]);
    expect(advice.held).toEqual([]);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenAnEpicWithOnlyAHeldQuestion_WhenActed_ThenAcceptNotFields", () => {
    const advice = notReady({ type: "epic" as never }, [heldGap("a1")]);
    expect(advice.heldOnly).toBe(true);
    expect(needsYouAction(advice, null)?.kind).toBe("accept_assumption");
  });

  it("GivenAHeldQuestionAndAnAskedOne_WhenActed_ThenAcceptDoesntLead", () => {
    const asked = { ...heldGap("a2"), status: "promoted" as never };
    const advice = notReady({}, [heldGap("a1"), asked]);
    expect(advice.heldOnly).toBe(false);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenTheReadyFieldsWerentRead_WhenAdvised_ThenTheChatStaysTheAction", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "not_ready", note: "n", at: AT },
      refineAssumptions: [heldGap("a1")],
    })!;
    expect(advice.held).toHaveLength(1);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });
});

describe("deployRunOf (AI-659)", () => {
  it("GivenADeployFailedNote_WhenRead_ThenOnlyAPlainRunPageIsTaken", () => {
    const page = "https://github.com/albernhagen/trail-log/actions/runs/555";
    expect(
      deployRunOf(
        `The dev deploy of abc failed: check the deploy workflow's run (${page}), then fix.`,
      ),
    ).toBe(page);
    expect(
      deployRunOf("The dev deploy of abc failed: check the deploy workflow's run, then fix."),
    ).toBeNull();
    expect(deployRunOf("see https://evil.example/actions/runs/5")).toBeNull();
    expect(deployRunOf(`${page}/job/7`)).toBeNull();
  });
});
