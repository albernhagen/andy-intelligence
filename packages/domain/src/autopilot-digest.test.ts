import { describe, expect, it } from "vitest";
import { AUTOPILOT_KIND_TEXT, autopilotDigestLine } from "./autopilot-digest";

describe("AUTOPILOT_KIND_TEXT", () => {
  // AI-1364: the Tolerance no longer limits answers, so the digest must not say it does.
  it("GivenAcceptRecommendation_WhenShown_ThenNamesWhatWaitsNotTheTolerance", () => {
    const text = AUTOPILOT_KIND_TEXT.accept_recommendation;
    expect(text).not.toMatch(/tolerance/i);
    expect(text).toBe(
      "Took the recommended answers, none about spend, access, merge rules or goals",
    );
  });

  it("GivenAnAcceptedRecommendation_WhenALineIsWritten_ThenItUsesTheNewText", () => {
    const line = autopilotDigestLine({
      actionId: "a1",
      kind: "accept_recommendation",
      what: AUTOPILOT_KIND_TEXT.accept_recommendation,
      subject: "AI-7: Fix it",
      reason: "2 questions",
      at: "2026-12-29T00:00:00.000Z",
      undone: false,
      href: "/p/AI/t/AI-7",
      undoHref: "/p/AI/settings",
      pullRequestUrl: null,
    });
    expect(line).toBe(
      "Took the recommended answers, none about spend, access, merge rules or goals: AI-7: Fix it · 2 questions",
    );
  });
});
