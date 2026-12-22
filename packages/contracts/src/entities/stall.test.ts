import { describe, expect, it } from "vitest";
import { STALL_DONE_MAX, Stall, stallDoneText, stallsDone, type StallAction } from "./stall";

/** AI-988: what was done about a stall, in a few words. */

const action = (over: Partial<StallAction> = {}): StallAction => ({
  kind: "started",
  step: "build",
  at: "2026-12-22T08:00:00.000Z",
  fixKey: null,
  refusal: null,
  note: "Started its build.",
  ...over,
});

describe("stallDoneText", () => {
  it("says nothing yet, the step started, or what the stall waits on", () => {
    expect(stallDoneText(null)).toBe("Nothing yet");
    expect(stallDoneText(action({ step: "sync" }))).toBe("Started its update from main");
    expect(stallDoneText(action({ kind: "flagged", step: null, fixKey: "AI-9" }))).toBe(
      "Waits on platform ticket AI-9",
    );
    expect(stallDoneText(action({ kind: "flagged", refusal: "cap", fixKey: null }))).toBe(
      "Flagged for Andy (its build was refused)",
    );
  });
});

describe("Stall", () => {
  it("reads a record written before actions as having none", () => {
    const old = Stall.parse({
      projectId: "p",
      ticketId: "t",
      ticketKey: "P-1",
      stage: "in_progress",
      prNumber: null,
      idleSince: "2026-12-22T08:00:00.000Z",
      firstSeenAt: "2026-12-22T10:00:00.000Z",
      lastSeenAt: "2026-12-22T10:00:00.000Z",
      blocked: [],
      open: true,
      closedAt: null,
    });
    expect(old.action).toBeNull();
    expect(stallsDone(Array.from({ length: STALL_DONE_MAX + 5 }, () => old))).toHaveLength(
      STALL_DONE_MAX,
    );
  });
});
