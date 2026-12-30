import { describe, expect, it } from "vitest";
import { NeedsYouCause } from "@andy/contracts";
import { CAUSE_ADVICE } from "../needs-you-advice";
import { adviceLine, needsYouAdvice } from "./advice";
import { systemReasonOf } from "./flags";
import { AT, reason } from "./testlib";

describe("needsYouAdvice", () => {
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
