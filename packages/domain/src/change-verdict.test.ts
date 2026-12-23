import { describe, expect, it } from "vitest";
import { changeVerdict } from "./change-verdict";

const w = (count: number, total: number, complete = true) => ({ count, total, complete });

describe("changeVerdict", () => {
  it("GivenTheRateFellByAQuarterOrMore_WhenJudged_ThenHelped", () => {
    expect(changeVerdict(w(8, 20), w(3, 20), false)).toBe("helped");
    expect(changeVerdict(w(4, 10), w(3, 10), false)).toBe("helped");
  });

  it("GivenTheRateRoseByAQuarterOrMore_WhenJudged_ThenWorse", () => {
    expect(changeVerdict(w(4, 20), w(5, 20), false)).toBe("worse");
    expect(changeVerdict(w(0, 10), w(1, 10), false)).toBe("worse");
  });

  it("GivenTheRateMovedLessThanAQuarter_WhenJudged_ThenNoEffect", () => {
    expect(changeVerdict(w(8, 20), w(7, 20), false)).toBe("no_effect");
    expect(changeVerdict(w(0, 10), w(0, 12), false)).toBe("no_effect");
  });

  it("GivenTooFewPrsOrTasks_WhenJudgedTheFirstTime_ThenTheWindowIsExtended", () => {
    expect(changeVerdict(w(1, 4), w(0, 20), false)).toBe("extend");
    expect(changeVerdict(w(5, 20), w(0, 4), false)).toBe("extend");
  });

  it("GivenTooFewPrsOrTasksAfterTheExtension_WhenJudged_ThenNotEnoughData", () => {
    expect(changeVerdict(w(5, 20), w(0, 4), true)).toBe("not_enough_data");
  });

  it("GivenAWindowWhoseReadHitItsCap_WhenJudged_ThenItCountsAsTooLittleData", () => {
    expect(changeVerdict(w(8, 20), w(3, 20, false), false)).toBe("extend");
    expect(changeVerdict(w(8, 20, false), w(3, 20), false)).toBe("extend");
    expect(changeVerdict(w(8, 20), w(3, 20, false), true)).toBe("not_enough_data");
  });

  it("GivenEnoughDataAfterTheExtension_WhenJudged_ThenARealVerdict", () => {
    expect(changeVerdict(w(5, 20), w(0, 6), true)).toBe("helped");
  });
});
