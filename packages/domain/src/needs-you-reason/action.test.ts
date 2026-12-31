import { describe, expect, it } from "vitest";
import { NeedsYouCause } from "@andy/contracts";
import { needsYouAction, needsYouLinks } from "./action";
import { needsYouAdvice } from "./advice";
import { CAUSE_RULES } from "./cause-rules";
import { taskLinkLabel } from "./failed-tasks";
import { AT } from "./testlib";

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
    // AI-1468: a failed live check starts again through its ticket's build start.
    const failed = needsYouAdvice({
      needsAttention: true,
      type: "chore",
      needsYouReason: {
        kind: "task_failed",
        step: "live-check",
        runId: "r1",
        reason: "ran out of turns",
        logUrl: null,
        at: AT,
      },
    })!;
    expect(needsYouAction(failed, null)).toMatchObject({ kind: "start", step: "build" });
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
