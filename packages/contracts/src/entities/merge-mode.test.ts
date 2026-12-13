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

describe("ticket overrides from a caller (AI-769)", () => {
  it("GivenEpicInANewTicketOrAnEdit_WhenParsed_ThenRefused", async () => {
    const { NewTicket, TicketFields } = await import("../ports");
    const base = { type: "feature", title: "Board" } as const;
    expect(NewTicket.safeParse({ ...base, overrides: { mergeMode: "epic" } }).success).toBe(false);
    expect(TicketFields.safeParse({ overrides: { mergeMode: "epic" } }).success).toBe(false);
    expect(TicketFields.parse({ overrides: { mergeMode: "manual" } })).toMatchObject({
      overrides: { mergeMode: "manual" },
    });
  });
});
