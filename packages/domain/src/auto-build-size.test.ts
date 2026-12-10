import { describe, expect, it } from "vitest";
import { autoBuildSizeHold, sizeHoldText } from "./auto-build-size";

describe("autoBuildSizeHold (AI-725)", () => {
  it("GivenNoLimit_WhenAnySize_ThenNothingHolds", () => {
    for (const size of ["S", "M", "L", null] as const) {
      expect(autoBuildSizeHold({ size }, null)).toBeNull();
      expect(autoBuildSizeHold({ size }, undefined)).toBeNull();
    }
  });

  it("GivenALimitOfM_WhenSized_ThenOnlyLargerTicketsAreHeld", () => {
    expect(autoBuildSizeHold({ size: "S" }, "M")).toBeNull();
    expect(autoBuildSizeHold({ size: "M" }, "M")).toBeNull();
    expect(autoBuildSizeHold({ size: "L" }, "M")).toBe("too_big");
  });

  it("GivenALimit_WhenTheTicketHasNoSize_ThenItIsHeld", () => {
    expect(autoBuildSizeHold({ size: null }, "L")).toBe("no_size");
  });

  it("GivenAHold_WhenWordsAreAsked_ThenTheyNameTheSizeAndTheLimit", () => {
    expect(sizeHoldText({ size: "M" }, "S")).toBe(
      "auto-build skips it: size M is above what auto-build takes (size S only); start it by hand",
    );
    expect(sizeHoldText({ size: null }, "M")).toBe(
      "auto-build skips it: it has no size and auto-build takes sizes S and M; size it or start it by hand",
    );
    expect(sizeHoldText({ size: "S" }, "S")).toBeNull();
  });
});
