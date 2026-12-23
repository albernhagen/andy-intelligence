import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { thenWeeklyEval, weeklyEval, weeklyEvalOf } from "./weekly-eval";

/** AI-1163: the weekly eval ask from the hourly stall check and the Monday model refresh. */
describe("weekly eval ask (AI-1163)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GivenAStart_WhenAsked_ThenItsOutcomeIsReturned", async () => {
    const startWeekly = vi.fn(async () => ({ outcome: "not_due" as const, reason: "Too soon." }));
    expect(await weeklyEval({ startWeekly })).toEqual({ outcome: "not_due", reason: "Too soon." });
    expect(startWeekly).toHaveBeenCalledOnce();
  });

  it("GivenStartWeeklyThrows_WhenAsked_ThenItIsLoggedAsFailedAndNeverThrows", async () => {
    const result = await weeklyEval({
      startWeekly: async () => {
        throw new Error("no usable eval case");
      },
    });
    expect(result).toEqual({ outcome: "failed", reason: "Error: no usable eval case" });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("weekly eval couldn't start"));
  });

  it("GivenNoTaskEvals_WhenWired_ThenNoAsk; GivenTaskEvals_ThenEachCallAsksOnce", async () => {
    expect(weeklyEvalOf(null)).toBeNull();
    const startWeekly = vi.fn(async () => ({ outcome: "not_due" as const, reason: "x" }));
    await weeklyEvalOf({ startWeekly })!();
    expect(startWeekly).toHaveBeenCalledOnce();
  });

  it("GivenTheMondayRefresh_WhenItRuns_ThenTheWeeklyRunIsAskedAfterItOnce", async () => {
    const order: string[] = [];
    const refresh = thenWeeklyEval(
      async () => {
        order.push("refresh");
        return ["models"];
      },
      {
        startWeekly: async () => {
          order.push("weekly");
          throw new Error("boom");
        },
      },
    );
    expect(await refresh()).toEqual(["models"]);
    expect(order).toEqual(["refresh", "weekly"]);
    expect(await thenWeeklyEval(async () => 1, null)()).toBe(1);
  });
});
