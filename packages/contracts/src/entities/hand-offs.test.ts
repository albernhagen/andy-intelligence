import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HAND_OFF_LIMITS, handOffsOf } from "./hand-offs";
import { BuildOutput } from "./index";

const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/build.schema.json", import.meta.url),
    "utf8",
  ),
);

describe("hand-offs (AI-989)", () => {
  it("GivenTheBuildSchema_WhenComparedWithTheLimits_ThenTheyMatch", () => {
    const h = schema.properties.handOffs;
    expect(schema.required).toContain("handOffs");
    expect(h.maxItems).toBe(HAND_OFF_LIMITS.max);
    expect(h.items.properties.step.maxLength).toBe(HAND_OFF_LIMITS.step);
    expect(h.items.properties.why.maxLength).toBe(HAND_OFF_LIMITS.why);
    expect(h.items.required).toEqual(["step", "onlyAndy", "why"]);
  });

  it("GivenNoHandOffs_WhenABuildResultIsRead_ThenItIsAnEmptyList", () => {
    const { handOffs: _, ...old } = {
      summary: "s",
      plan: {
        files: ["a.ts"],
        steps: ["x"],
        tests: [],
        riskiestStep: "y",
        rejectedAlternatives: [],
      },
      deviations: [],
      verification: [{ command: "pnpm test", passed: true, output: "" }],
      failingTestFiles: [],
      handOffs: undefined,
    };
    const parsed = BuildOutput.parse(old);
    expect(parsed.handOffs).toEqual([]);
  });

  it("GivenMessyEntries_WhenRead_ThenCutDedupedAndUnclearOwnersDropped", () => {
    const long = "a ".repeat(400);
    const out = handOffsOf([
      { step: "Run make staticcheck", onlyAndy: false, why: "no Go lint\nin sandbox" },
      { step: "run make  staticcheck", onlyAndy: true, why: "" },
      { step: "Who does this?", why: "" },
      { step: long, onlyAndy: true },
      "not an object",
      { step: "   ", onlyAndy: false, why: "" },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      step: "Run make staticcheck",
      onlyAndy: false,
      why: "no Go lint in sandbox",
    });
    expect(out[1]!.step).toHaveLength(HAND_OFF_LIMITS.step);
    expect(out[1]!.why).toBe("");
  });

  it("GivenTooManySteps_WhenRead_ThenAtMostTheMax", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      step: `s${i}`,
      onlyAndy: false,
      why: "",
    }));
    expect(handOffsOf(many)).toHaveLength(HAND_OFF_LIMITS.max);
    expect(handOffsOf("nope")).toEqual([]);
  });
});
