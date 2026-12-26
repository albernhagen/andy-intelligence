import { afterEach, describe, expect, it, vi } from "vitest";
import { callBudgetDelays, delayHourlyPass } from "./call-budget";

const reading = (remaining: number) => ({ remaining, limit: 5000 });

describe("callBudgetDelays (AI-1062)", () => {
  it("GivenPlentyOfCallsLeft_WhenAsked_ThenNoPriorityWaits", () => {
    for (const p of ["high", "normal", "low"] as const) {
      expect(callBudgetDelays(p, reading(2000))).toBe(false);
    }
  });

  it("GivenALowBudget_WhenAsked_ThenOnlyLowPriorityWaits", () => {
    expect(callBudgetDelays("low", reading(1999))).toBe(true);
    expect(callBudgetDelays("normal", reading(1999))).toBe(false);
    expect(callBudgetDelays(undefined, reading(1999))).toBe(false);
    expect(callBudgetDelays("high", reading(1999))).toBe(false);
  });

  it("GivenAVeryLowBudget_WhenAsked_ThenOnlyHighPriorityRuns", () => {
    expect(callBudgetDelays("low", reading(1249))).toBe(true);
    expect(callBudgetDelays("normal", reading(1249))).toBe(true);
    expect(callBudgetDelays(undefined, reading(1249))).toBe(true);
    expect(callBudgetDelays("high", reading(1249))).toBe(false);
    expect(callBudgetDelays("normal", reading(1250))).toBe(false);
  });

  it("GivenNoFreshReadingOrABadLimit_WhenAsked_ThenEveryPassRuns", () => {
    expect(callBudgetDelays("low", null)).toBe(false);
    expect(callBudgetDelays("low", { remaining: 0, limit: 0 })).toBe(false);
  });
});

describe("delayHourlyPass (AI-1062)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("GivenALowBudget_WhenALowPriorityPassIsDelayed_ThenItLogsProjectPassAndCallsLeft", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      delayHourlyPass({ id: "medi", dispatchPriority: "low" }, "fix sweep", reading(1500)),
    ).toBe(true);
    const line = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(line).toMatchObject({
      message: "hourly pass delayed: GitHub call budget low",
      projectId: "medi",
      pass: "fix sweep",
      priority: "low",
      callsLeft: 1500,
      limit: 5000,
    });
  });

  it("GivenARunningPass_WhenChecked_ThenNothingIsLogged", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      delayHourlyPass({ id: "ai", dispatchPriority: "high" }, "open PR pass", reading(10)),
    ).toBe(false);
    expect(delayHourlyPass({ id: "ai" }, "open PR pass", null)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});
