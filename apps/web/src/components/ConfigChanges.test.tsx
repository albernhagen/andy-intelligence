import { describe, expect, it } from "vitest";
import { sweepText } from "./ConfigChanges";

const swept = {
  throttled: false,
  findingsRead: 12,
  tasksRead: 4,
  created: ["cc-1"],
  alreadyPending: ["cc-2", "cc-3"],
  heldByCap: 0,
  failed: 0,
};

describe("sweepText (AI-1118)", () => {
  it("GivenASweep_WhenShown_ThenItSaysWhatWentToTheNextImproveRun", () => {
    expect(sweepText(swept)).toBe(
      "12 findings and 4 agent tasks read: 1 new for the next Improve run, 2 updated with new evidence.",
    );
  });

  it("GivenHeldAndFailedProblems_WhenShown_ThenBothAreCounted", () => {
    expect(sweepText({ ...swept, heldByCap: 2, failed: 1 })).toContain(
      ", 2 held (10 waiting at most), 1 not saved (tried again on the next event).",
    );
  });

  it("GivenAThrottledSweep_WhenShown_ThenItSaysTryAgain", () => {
    expect(sweepText({ ...swept, throttled: true })).toBe(
      "Checked under a minute ago; try again shortly.",
    );
  });
});
