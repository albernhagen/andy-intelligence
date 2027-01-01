import type { AutopilotAction } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { AUTOPILOT_KIND_TEXT, autopilotDigest, autopilotDigestLine } from "./autopilot-digest";

describe("autopilotDigest (AI-721)", () => {
  const action = (
    id: string,
    at: string,
    over: Partial<AutopilotAction> = {},
  ): AutopilotAction => ({
    id,
    projectId: "ai",
    kind: "move_to_done",
    subject: { type: "ticket", id: "t7", title: "AI-7: Stuck one" },
    reason: "It sat in Verifying for over 2 hours.",
    at,
    pullRequest: null,
    undoneAt: null,
    undoneBy: null,
    ...over,
  });

  it("GivenActionsInAndBeforeTheWindow_WhenListed_ThenOnlyTheWindowsNewestFirstWithLinks", () => {
    const entries = autopilotDigest(
      "ai",
      [
        action("a0", "2026-11-07T12:00:00.000Z"),
        action("a1", "2026-11-09T10:00:00.000Z"),
        action("a2", "2026-11-09T12:00:00.000Z", {
          kind: "reject_config_change",
          subject: { type: "config_change", id: "c1", title: "Review lesson: unbounded" },
          reason: "Recommended reject: one PR only.",
          undoneAt: "2026-11-09T13:00:00.000Z",
          undoneBy: "andy",
        }),
      ],
      { from: new Date("2026-11-08T22:00:00.000Z"), to: new Date("2026-11-09T22:00:00.000Z") },
    );

    expect(entries.map((a) => a.actionId)).toEqual(["a2", "a1"]);
    expect(entries[0]).toMatchObject({
      what: "Rejected config proposal",
      undone: true,
      href: "/p/ai/settings#automation",
      undoHref: "/p/ai/settings#automation",
    });
    expect(entries[1]).toMatchObject({ what: "Moved to Done", href: "/p/ai/t/AI-7" });
    expect(autopilotDigestLine(entries[0]!)).toBe(
      "Rejected config proposal: Review lesson: unbounded · Recommended reject: one PR only. (undone)",
    );
  });
});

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
