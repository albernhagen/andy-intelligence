import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HAND_OFF_LIMITS,
  UNRUN_CHECK_LIMITS,
  UnrunCheckKind,
  handOffsOf,
  unrunChecksOf,
} from "./hand-offs";
import { DRAFT_QUESTION_LIMITS, QUESTION_FORMAT_LIMITS } from "./question-format";
import { AskedQuestion } from "../ports/work-tracker";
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
    expect(h.items.required).toEqual(["step", "onlyAndy", "why", "decision", "waitsOn", "check"]);
    expect(h.items.properties.waitsOn.maxItems).toBe(HAND_OFF_LIMITS.waitsOn);
    const d = h.items.properties.decision;
    expect(d.properties.question.maxLength).toBe(DRAFT_QUESTION_LIMITS.question);
    expect(d.properties.context.maxLength).toBe(QUESTION_FORMAT_LIMITS.context);
    expect(d.properties.options.minItems).toBe(2);
    expect(d.properties.options.maxItems).toBe(DRAFT_QUESTION_LIMITS.options);
    const option = d.properties.options.items.properties;
    expect(option.label.maxLength).toBe(QUESTION_FORMAT_LIMITS.label);
    expect(option.consequence.maxLength).toBe(QUESTION_FORMAT_LIMITS.consequence);
    expect(option.effect.enum).toEqual(["build", "close"]);
    expect(d.properties.recommendation.properties.reason.maxLength).toBe(
      QUESTION_FORMAT_LIMITS.reason,
    );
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

  describe("AI-1221: a decision for Andy", () => {
    const decision = {
      question: "Should the step list be sorted alphabetically?",
      context: "The build page lists steps in the order callers rely on.",
      options: [
        { label: "Sort them", consequence: "Callers need updating.", effect: "build" },
        { label: "Keep the order", consequence: "Nothing changes.", effect: "close" },
      ],
      recommendation: { answer: "Keep the order", reason: "Callers rely on it." },
    };
    const step = (d: unknown, onlyAndy = true) =>
      handOffsOf([{ step: "Decide the sort order", onlyAndy, why: "", decision: d }])[0]!;

    it("GivenAWellFormedDecision_WhenRead_ThenItIsKept", () => {
      expect(step(decision).decision).toEqual(decision);
    });

    it("GivenNoRecommendation_WhenRead_ThenItIsKeptWithNone", () => {
      expect(step({ ...decision, recommendation: null }).decision?.recommendation).toBeNull();
    });

    it.each([
      ["no question mark", { ...decision, question: "Sort the steps" }],
      ["one option", { ...decision, options: [decision.options[0]] }],
      [
        "a recommendation that is no option",
        { ...decision, recommendation: { answer: "Maybe", reason: "r" } },
      ],
      [
        "text over its cap",
        { ...decision, context: "x".repeat(QUESTION_FORMAT_LIMITS.context + 1) },
      ],
      [
        "an unknown effect",
        { ...decision, options: [decision.options[0], { ...decision.options[1], effect: "run" }] },
      ],
      [
        "two options with one label",
        { ...decision, options: [decision.options[0], decision.options[0]] },
      ],
    ])("GivenADecisionWith%s_WhenRead_ThenTheStepStaysAPlainStep", (_, bad) => {
      const read = step(bad);
      expect(read.step).toBe("Decide the sort order");
      expect(read.decision).toBeUndefined();
    });

    it("GivenADecisionOnAPlatformStep_WhenRead_ThenItIsDropped", () => {
      expect(step(decision, false).decision).toBeUndefined();
    });
  });
});

describe("AI-1286: the tickets a step waits for", () => {
  const read = (waitsOn: unknown, more: Record<string, unknown> = {}) =>
    handOffsOf([{ step: "Set the key", onlyAndy: true, why: "", waitsOn, ...more }])[0]!;

  it("GivenKeysInAnyCase_WhenRead_ThenTheyAreUpperCasedOnceEachAndCapped", () => {
    expect(read(["medi-197", "MEDI-197", " MEDI-1 ", "MEDI-2", "MEDI-3"]).waitsOn).toEqual([
      "MEDI-197",
      "MEDI-1",
      "MEDI-2",
    ]);
  });

  it("GivenValuesThatAreNoKeys_WhenRead_ThenTheyAreIgnored", () => {
    expect(read(["first deploy", 7, "MEDI-"]).waitsOn).toBeUndefined();
    expect(read("MEDI-197").waitsOn).toBeUndefined();
  });

  it("GivenAPlatformStep_WhenRead_ThenItsWaitIsDropped", () => {
    expect(read(["MEDI-197"], { onlyAndy: false }).waitsOn).toBeUndefined();
  });

  it("GivenADecision_WhenRead_ThenItsWaitIsDroppedSoItIsAskedAtOnce", () => {
    const decision = {
      question: "Which region?",
      context: "",
      options: [
        { label: "US", consequence: "Nearer.", effect: "build" },
        { label: "EU", consequence: "Further.", effect: "close" },
      ],
      recommendation: null,
    };
    const step = read(["MEDI-197"], { decision });
    expect(step.decision).toBeDefined();
    expect(step.waitsOn).toBeUndefined();
  });
});

describe("AI-1511: a step that is only a hand check", () => {
  const read = (more: Record<string, unknown>) =>
    handOffsOf([{ step: "Open it on an iPhone", onlyAndy: true, why: "", ...more }])[0]!;

  it("GivenAnAndyStepMarkedACheck_WhenRead_ThenTheMarkIsKeptBesideWhatItWaitsFor", () => {
    expect(read({ check: true, waitsOn: ["AI-7"] })).toMatchObject({
      check: true,
      waitsOn: ["AI-7"],
    });
  });

  it.each([
    ["false", { check: false }],
    ["no value", {}],
    ["text", { check: "true" }],
    ["a platform step", { check: true, onlyAndy: false }],
    [
      "a decision",
      {
        check: true,
        decision: {
          question: "Keep it?",
          context: "",
          options: [
            { label: "Yes", consequence: "Stays.", effect: "close" },
            { label: "No", consequence: "Goes.", effect: "build" },
          ],
          recommendation: null,
        },
      },
    ],
  ])("Given%s_WhenRead_ThenItIsNoHandCheck", (_, more) => {
    expect(read(more).check).toBeUndefined();
  });
});

describe("AI-1221: asked questions can't set an effect", () => {
  it("GivenAChoiceWithAnEffect_WhenAskedThroughTheApi_ThenTheEffectIsDropped", () => {
    const asked = AskedQuestion.parse({
      text: "Sort them?",
      choices: [{ label: "Yes", consequence: "Sorted.", effect: "close" }],
    });
    expect(asked.choices).toEqual([{ label: "Yes", consequence: "Sorted." }]);
  });
});

describe("checks a build couldn't run (AI-1557)", () => {
  const check = { command: "make staticcheck", kind: "command", reason: "No download" };

  it("GivenTheBuildSchema_WhenComparedWithTheLimits_ThenTheyMatch", () => {
    const u = schema.properties.unrunChecks;
    expect(schema.required).toContain("unrunChecks");
    expect(u.maxItems).toBe(UNRUN_CHECK_LIMITS.max);
    expect(u.items.required).toEqual(["command", "kind", "reason"]);
    expect(u.items.properties.command.maxLength).toBe(UNRUN_CHECK_LIMITS.command);
    expect(u.items.properties.reason.maxLength).toBe(UNRUN_CHECK_LIMITS.reason);
    expect(u.items.properties.kind.enum).toEqual(UnrunCheckKind.options);
  });

  it("GivenMessyEntries_WhenRead_ThenCutToOneLineAndUnclearOnesDropped", () => {
    expect(
      unrunChecksOf([
        { ...check, command: " make\n staticcheck " },
        check,
        { ...check, kind: "guess" },
        { kind: "command", reason: "" },
        { command: "x".repeat(500), kind: "browser", reason: 3 },
        null,
      ]),
    ).toEqual([
      check,
      { command: `${"x".repeat(UNRUN_CHECK_LIMITS.command - 1)}…`, kind: "browser", reason: "" },
    ]);
    expect(unrunChecksOf("make lint")).toEqual([]);
  });

  it("GivenTooMany_WhenRead_ThenAtMostTheMax", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...check, command: `make c${i}` }));
    expect(unrunChecksOf(many)).toHaveLength(UNRUN_CHECK_LIMITS.max);
  });
});
