import { describe, expect, it } from "vitest";
import {
  STALL_LINES_MAX,
  Stall,
  stallActionText,
  stallLinesOf,
  stallStageText,
  type StallAction,
} from "./stall";

/** AI-988: how a stall and what was done about it read on the dashboard and in the digest. */

const action = (over: Partial<StallAction>): StallAction => ({
  kind: "started",
  step: "build",
  fixKey: null,
  note: "",
  at: "2026-12-22T08:00:00.000Z",
  ...over,
});

const stall = (key: string, firstSeenAt: string): Stall =>
  Stall.parse({
    projectId: "p",
    ticketId: key.toLowerCase(),
    ticketKey: key,
    stage: "in_progress",
    prNumber: null,
    idleSince: "2026-12-22T05:00:00.000Z",
    firstSeenAt,
    lastSeenAt: firstSeenAt,
    blocked: [],
    open: true,
    closedAt: null,
  });

describe("stall text (AI-988)", () => {
  it("GivenEachAction_WhenShown_ThenItSaysWhatWasDone", () => {
    expect(stallActionText(null)).toBe("Nothing done yet");
    expect(stallActionText(action({ step: "sync" }))).toBe("Started its update from main");
    expect(stallActionText(action({ kind: "filed", step: null, fixKey: "AI-9" }))).toBe(
      "Waits on platform fix AI-9",
    );
    expect(stallActionText(action({ kind: "flagged", step: null }))).toBe("Flagged in Needs-you");
    expect(stallStageText("ready_for_review")).toBe("Ready for review");
  });

  it("GivenARecordStoredBeforeActions_WhenRead_ThenItsActionIsNull", () => {
    expect(stall("P-1", "2026-12-22T08:00:00.000Z").action).toBeNull();
  });

  it("GivenManyStalls_WhenListed_ThenOldestFirstUpToTheCap", () => {
    const many = Array.from({ length: STALL_LINES_MAX + 2 }, (_, i) =>
      stall(`P-${i}`, `2026-12-22T${String(20 - i).padStart(2, "0")}:00:00.000Z`),
    );
    const lines = stallLinesOf(many);
    expect(lines).toHaveLength(STALL_LINES_MAX);
    expect(lines[0]).toEqual({
      ticketKey: `P-${STALL_LINES_MAX + 1}`,
      stage: "in_progress",
      action: null,
    });
  });
});
