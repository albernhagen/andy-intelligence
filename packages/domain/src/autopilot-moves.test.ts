import type { Ticket, ToleranceDrop } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { AUTOPILOT_LIMITS, type AutopilotContext } from "./autopilot";
import {
  MOVE_REASON,
  keptReasonOf,
  keptToleranceReason,
  moveChoice,
  moveFlag,
} from "./autopilot-moves";
import { systemReasonOf } from "./needs-you-reason";

const NOW = new Date("2026-12-21T09:00:00.000Z");

const ctx: AutopilotContext = { enabled: true, undone: new Set(), lastDay: 0 };

/** A `tolerance_lowered` row as the weekly check files it: a chore in Backlog. */
const row = (over: Partial<Ticket> = {}) =>
  ({
    id: "t1",
    key: "AI-9",
    title: "Tolerance lowered: an outcome number crossed its line",
    type: "chore",
    stage: "backlog",
    archived: false,
    needsAttention: true,
    needsYouReason: systemReasonOf("tolerance_lowered", "Lowered.", NOW),
    sentBackReason: null,
    ...over,
  }) as Ticket;

const drop = (over: Partial<ToleranceDrop> = {}): ToleranceDrop => ({
  week: "2026-12-14T00:00:00.000Z",
  at: NOW.toISOString(),
  previous: { size: "M" },
  lowered: { size: "S" },
  ticketId: "t1",
  ...over,
});

describe("moveChoice on a lowered-Tolerance row (AI-1412)", () => {
  it.each(["backlog", "ready", "in_progress"] as const)(
    "GivenAnOpenRowIn%s_WhenChosen_ThenItMovesToDone",
    (stage) => {
      expect(moveChoice(row({ stage }), ctx)).toEqual({
        act: true,
        kind: "move_to_done",
        reason: MOVE_REASON.tolerance_lowered,
      });
    },
  );

  it.each([
    ["off", { ...ctx, enabled: false }],
    ["undone", { ...ctx, undone: new Set(["t1"]) }],
    ["daily_cap", { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
  ] as const)("GivenARowAutopilotMustLeave_WhenChosen_ThenItAsksWith%s", (why, c) => {
    expect(moveChoice(row(), c)).toEqual({ act: false, why });
  });

  it.each([
    ["Done", row({ stage: "done" })],
    ["archived", row({ archived: true })],
    ["no longer flagged", row({ needsAttention: false })],
  ] as const)("GivenARowThatIs%s_WhenChecked_ThenNotAMoveFlag", (_, t) => {
    expect(moveFlag(t)).toBeNull();
  });
});

describe("keptToleranceReason", () => {
  it("GivenTheRowsDrop_WhenWritten_ThenItNamesTheToleranceFromAndTo", () => {
    const reason = keptToleranceReason(drop(), "t1");
    expect(reason).toContain("from Size up to M to Size up to S");
    expect(reason).toContain("never restores");
  });

  it("GivenADropNeverLinkedToARow_WhenWritten_ThenItStillNamesIt", () => {
    expect(keptToleranceReason(drop({ ticketId: null }), "t1")).toContain(
      "from Size up to M to Size up to S",
    );
  });

  it("GivenARowAtTheLowestLevel_WhenWritten_ThenItSaysTheToleranceStays", () => {
    const reason = keptToleranceReason(drop({ previous: { size: "S" } }), "t1");
    expect(reason).toContain("at its lowest, Size up to S");
  });

  it.each([
    ["no drop", null],
    ["a later row's drop", drop({ ticketId: "t2" })],
    ["a restored drop", drop({ previous: null, lowered: null })],
  ] as const)("GivenNotThisRowsDrop_%s_WhenWritten_ThenNull", (_, d) => {
    expect(keptToleranceReason(d, "t1")).toBeNull();
  });
});

describe("keptReasonOf", () => {
  const flag = systemReasonOf("tolerance_lowered", "Lowered.", NOW);

  it("GivenTheProjectReadFails_WhenRead_ThenNullSoTheGeneralReasonIsUsed", async () => {
    const tracker = { getProject: () => Promise.reject(new Error("read failed")) };
    expect(await keptReasonOf(tracker, "ai", "t1", flag)).toBeNull();
  });

  it("GivenAnotherCause_WhenRead_ThenNullWithoutAProjectRead", async () => {
    const tracker = { getProject: () => Promise.reject(new Error("never read")) };
    const stuck = systemReasonOf("verifying_stuck", "Stuck.", NOW);
    expect(await keptReasonOf(tracker, "ai", "t1", stuck)).toBeNull();
  });
});
