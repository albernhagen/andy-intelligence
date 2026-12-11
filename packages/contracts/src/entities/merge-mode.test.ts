import { describe, expect, it } from "vitest";
import { MergeMode, MergeModeChoice } from "./merge-mode";
import { TicketOverrides } from "./index";

describe("MergeMode (AI-769)", () => {
  it("GivenAStoredEpicMode_WhenRead_ThenItReadsAsManual", () => {
    expect(MergeMode.parse("epic")).toBe("manual");
    expect(TicketOverrides.parse({ mergeMode: "epic" })).toEqual({ mergeMode: "manual" });
  });

  it("GivenTheOtherModes_WhenRead_ThenTheyAreKept", () => {
    for (const mode of MergeModeChoice.options) expect(MergeMode.parse(mode)).toBe(mode);
  });

  it("GivenEpic_WhenChosen_ThenRefused", () => {
    expect(MergeModeChoice.options).toEqual(["manual", "low-risk", "all-clean"]);
    expect(MergeModeChoice.safeParse("epic").success).toBe(false);
  });
});
