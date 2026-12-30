import { describe, expect, it } from "vitest";
import { StartRefusal } from "@andy/contracts";
import { START_REFUSAL_RULES } from "../start-refusal";
import { needsYouAction } from "./action";
import { needsYouAdvice } from "./advice";
import { deployRunOf } from "./platform";
import { AT } from "./testlib";

describe("needsYouAction for a start refusal (AI-868)", () => {
  const PR = { number: 551, url: "https://github.com/o/r/pull/551" };

  // AI-868: the guard, per stored refusal of a task that couldn't start.
  it("GivenEveryStartRefusal_WhenActed_ThenItsOwnActionAndNoRestartThatRepeats", () => {
    const expected: Record<StartRefusal, unknown> = {
      routing: { kind: "settings", label: "Open model settings", section: "models" },
      model_pin: { kind: "fields", label: "Change the model pin" },
      cap: { kind: "start", step: "refine", label: "Start refine task again" },
      builds_off: { kind: "settings", label: "Turn on builds", section: "automation" },
      dispatch: { kind: "start", step: "refine", label: "Start refine task again" },
    };
    for (const refusedBy of StartRefusal.options) {
      const advice = needsYouAdvice({
        needsAttention: true,
        needsYouReason: {
          kind: "system",
          cause: "start_failed",
          note: "Couldn't start.",
          at: AT,
          start: { refusedBy, step: "refine" },
        },
      })!;
      const action = needsYouAction(advice, PR);
      expect(action, refusedBy).toEqual(expected[refusedBy]);
      const rule = START_REFUSAL_RULES[refusedBy];
      if (rule.restart === "repeats") expect(action?.kind, refusedBy).not.toBe("start");
      expect(advice.nextStep, refusedBy).toBe(rule.nextStep);
    }
  });
});

describe("deployRunOf (AI-659)", () => {
  it("GivenADeployFailedNote_WhenRead_ThenOnlyAPlainRunPageIsTaken", () => {
    const page = "https://github.com/albernhagen/trail-log/actions/runs/555";
    expect(
      deployRunOf(
        `The dev deploy of abc failed: check the deploy workflow's run (${page}), then fix.`,
      ),
    ).toBe(page);
    expect(
      deployRunOf("The dev deploy of abc failed: check the deploy workflow's run, then fix."),
    ).toBeNull();
    expect(deployRunOf("see https://evil.example/actions/runs/5")).toBeNull();
    expect(deployRunOf(`${page}/job/7`)).toBeNull();
  });
});
