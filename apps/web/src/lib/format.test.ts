import { describe, expect, it } from "vitest";
import { progressText } from "./format";

describe("progressText (AI-542)", () => {
  it("GivenNoTickets_WhenFormatted_ThenNoTicketsYetNotZeroOfZero", () => {
    expect(progressText(0, 0)).toBe("No tickets yet");
  });

  it("GivenTickets_WhenFormatted_ThenDoneOfTotal", () => {
    expect(progressText(3, 5)).toBe("3 of 5 done");
    expect(progressText(1200, 2500)).toBe("1,200 of 2,500 done");
  });
});
