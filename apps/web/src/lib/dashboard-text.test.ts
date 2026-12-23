import { describe, expect, it } from "vitest";
import { idleReasonText, lastMergeText, openStallsText, stallLineText } from "./dashboard-text";

describe("lastMergeText (AI-1064)", () => {
  it("GivenAMerge_WhenShown_ThenItsTime", () => {
    const text = lastMergeText({ lastMergeAt: "2026-12-20T12:00:00.000Z", mergesReadBack: null });
    expect(text).toMatch(/^Dec 2\d/);
  });

  it("GivenEveryMergeReadAndNoneFound_WhenShown_ThenNeverMerged", () => {
    expect(lastMergeText({ lastMergeAt: null, mergesReadBack: null })).toBe("Never merged");
  });

  it("GivenTheReadCapReachedWithoutAMerge_WhenShown_ThenHowFarBackItLooked", () => {
    expect(lastMergeText({ lastMergeAt: null, mergesReadBack: "2026-11-04T12:00:00.000Z" })).toBe(
      "No merge found back to Nov 4, 2026",
    );
  });
});

describe("idleReasonText (AI-1064)", () => {
  it("GivenAPause_WhenShown_ThenThePause", () => {
    expect(idleReasonText({ reason: "auto_build_off", stalled: false })).toBe("Auto-build off");
  });

  it("GivenNoReason_WhenShown_ThenStalledOrNotIdle", () => {
    expect(idleReasonText({ reason: null, stalled: true })).toBe("No reason recorded");
    expect(idleReasonText({ reason: null, stalled: false })).toBe("Not idle");
  });
});

describe("openStallsText (AI-987)", () => {
  it("shows the count, zero included, and says when it wasn't read", () => {
    expect(openStallsText({ openStalls: 3 })).toBe("3");
    expect(openStallsText({ openStalls: 0 })).toBe("0");
    expect(openStallsText({ openStalls: null })).toBe("Not read");
  });
});

describe("stallLineText (AI-988)", () => {
  it("GivenAStallAndItsAction_WhenShown_ThenStageAndWhatWasDone", () => {
    const action = {
      kind: "filed" as const,
      step: null,
      fixKey: "AI-900",
      note: "Nothing could start.",
      at: "2026-12-22T07:30:00.000Z",
    };
    expect(stallLineText({ ticketKey: "MEDI-16", stage: "ready_for_review", action })).toBe(
      "Ready for review · Waits on platform fix AI-900",
    );
    expect(stallLineText({ ticketKey: "MEDI-17", stage: "in_progress", action: null })).toBe(
      "In progress · Nothing done yet",
    );
  });
});
