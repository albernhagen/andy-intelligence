import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BUILD_LIMITS,
  BuildCheck,
  BuildOutput,
  BuildPlan,
  BuildReleaseNote,
  BuildSelfReview,
} from "./index";
import { PACKAGE_LIMITS, PackageScriptCommand, PackageScriptName, PlanPackage } from "./packages";

// The schema the executor hands the build agent (`--json-schema`). It must stay in step with
// BuildOutput, which the control plane checks the result against.
const schemaText = readFileSync(
  new URL("../../../../platform/procedures/build.schema.json", import.meta.url),
  "utf8",
);
const schema = JSON.parse(schemaText);
const plan = schema.properties.plan;
const check = schema.properties.verification.items;

/** A string schema's cap and pattern, as the agent's schema file writes them. */
const shapeOf = (s: z.ZodString) => {
  const { maxLength, pattern } = z.toJSONSchema(s);
  return { maxLength, pattern };
};

const validBuildOutput = {
  summary: "Adds the build dispatcher.",
  plan: {
    files: ["packages/domain/src/build-dispatch.ts"],
    steps: ["Write the dispatcher", "Test it"],
    tests: ["GivenReadyTickets_WhenNext_ThenTopRankStarts"],
    riskiestStep: "Ordering by rank",
    rejectedAlternatives: ["Polling: the system is event-driven"],
    packages: [],
  },
  deviations: [],
  verification: [{ command: "pnpm test", passed: true, output: "42 passed" }],
  failingTestFiles: [],
  neededPackages: [],
  neededGoModules: [],
  deletePaths: [],
};

describe("BuildOutput", () => {
  it("GivenTheAgentSchemaFile_WhenComparedWithTheLimits_ThenTheyMatch", () => {
    expect(schema.properties.summary.maxLength).toBe(BUILD_LIMITS.summary);
    expect(plan.properties.files.maxItems).toBe(BUILD_LIMITS.maxFiles);
    expect(plan.properties.files.items.maxLength).toBe(BUILD_LIMITS.path);
    expect(plan.properties.steps.maxItems).toBe(BUILD_LIMITS.maxSteps);
    expect(plan.properties.tests.maxItems).toBe(BUILD_LIMITS.maxTests);
    expect(plan.properties.riskiestStep.maxLength).toBe(BUILD_LIMITS.item);
    expect(plan.properties.rejectedAlternatives.maxItems).toBe(BUILD_LIMITS.maxAlternatives);
    expect(schema.properties.deviations.maxItems).toBe(BUILD_LIMITS.maxDeviations);
    expect(schema.properties.verification.minItems).toBe(1);
    expect(schema.properties.verification.maxItems).toBe(BUILD_LIMITS.maxChecks);
    expect(check.properties.command.maxLength).toBe(BUILD_LIMITS.command);
    expect(check.properties.output.maxLength).toBe(BUILD_LIMITS.checkOutput);
    expect(schema.properties.failingTestFiles.items.maxLength).toBe(BUILD_LIMITS.path);
    expect(plan.properties.packages.maxItems).toBe(BUILD_LIMITS.maxPackages);
    expect(plan.properties.packages.items.properties.name.maxLength).toBe(PACKAGE_LIMITS.name);
    expect(plan.properties.packages.items.properties.why.maxLength).toBe(PACKAGE_LIMITS.why);
    const pkg = plan.properties.packages.items;
    expect(Object.keys(pkg.properties).sort()).toEqual(Object.keys(PlanPackage.shape).sort());
    // AI-1455: the script is optional; every other field is required.
    expect([...pkg.required, "script"].sort()).toEqual(Object.keys(PlanPackage.shape).sort());
    const script = pkg.properties.script;
    expect(script.properties.name).toMatchObject(shapeOf(PackageScriptName));
    expect(script.properties.command).toMatchObject(shapeOf(PackageScriptCommand));
    expect(schema.properties.neededPackages.maxItems).toBe(PACKAGE_LIMITS.maxPackages);
    expect(schema.properties.deletePaths.maxItems).toBe(BUILD_LIMITS.maxDeletes);
    expect(schema.properties.deletePaths.items.maxLength).toBe(BUILD_LIMITS.path);
    expect([...schema.required].sort()).toEqual(Object.keys(BuildOutput.shape).sort());
    expect([...plan.required].sort()).toEqual(Object.keys(BuildPlan.shape).sort());
    expect([...check.required].sort()).toEqual(Object.keys(BuildCheck.shape).sort());
    const note = schema.properties.releaseNote;
    // AI-1129: agents no longer write needsYou (it comes from Andy-only handOffs); old results keep it.
    expect(Object.keys(note.properties).sort()).toEqual(
      Object.keys(BuildReleaseNote.shape)
        .filter((k) => k !== "needsYou")
        .sort(),
    );
    expect([...note.required].sort()).toEqual(["howItWorks", "whatChanged"]);
    for (const field of Object.values<{ maxLength: number }>(note.properties)) {
      expect(field.maxLength).toBe(BUILD_LIMITS.releaseNoteField);
    }
    const review = schema.properties.selfReview;
    expect([...review.required].sort()).toEqual(Object.keys(BuildSelfReview.shape).sort());
    expect(review.properties.findings.maximum).toBe(BUILD_LIMITS.maxReviewCount);
    expect(review.properties.fixed.maximum).toBe(BUILD_LIMITS.maxReviewCount);
    expect(review.properties.open.maxItems).toBe(BUILD_LIMITS.maxReviewOpen);
    expect(review.properties.open.items.maxLength).toBe(BUILD_LIMITS.item);
  });

  it("GivenAResultWrittenBeforeTheSelfReview_WhenParsed_ThenItIsAccepted", () => {
    expect(BuildOutput.parse(validBuildOutput).selfReview).toBeUndefined();
    const selfReview = { findings: 3, fixed: 2, open: ["Flaky clock test: out of scope"] };
    expect(BuildOutput.parse({ ...validBuildOutput, selfReview }).selfReview).toEqual(selfReview);
  });

  it("GivenASelfReviewWithANegativeOrFractionalCount_WhenParsed_ThenItIsRejected", () => {
    for (const findings of [-1, 1.5, BUILD_LIMITS.maxReviewCount + 1]) {
      const selfReview = { findings, fixed: 0, open: [] };
      expect(BuildOutput.safeParse({ ...validBuildOutput, selfReview }).success).toBe(false);
    }
  });

  it("GivenAResultWrittenBeforeReleaseNotes_WhenParsed_ThenItIsAccepted", () => {
    expect(BuildOutput.parse(validBuildOutput).releaseNote).toBeUndefined();
    const note = { whatChanged: "Boards show tickets.", howItWorks: "A query by rank." };
    expect(BuildOutput.parse({ ...validBuildOutput, releaseNote: note }).releaseNote).toEqual(note);
    expect(
      BuildOutput.safeParse({ ...validBuildOutput, releaseNote: { whatChanged: "x" } }).success,
    ).toBe(false);
  });

  it("GivenTheAgentSchemaFile_WhenPassedAsAShellArgument_ThenItHasNoSingleQuote", () => {
    expect(schemaText).not.toContain("'");
  });

  it("GivenAValidResult_WhenParsed_ThenItIsAccepted", () => {
    expect(BuildOutput.parse(validBuildOutput)).toEqual({
      ...validBuildOutput,
      handOffs: [],
      unrunChecks: [],
      agentFileEdits: [],
    });
  });

  it("GivenNoVerification_WhenParsed_ThenItIsRejected", () => {
    expect(BuildOutput.safeParse({ ...validBuildOutput, verification: [] }).success).toBe(false);
  });

  it("GivenAResultWrittenBeforePackages_WhenParsed_ThenPackagesDefaultToEmpty", () => {
    const old: Record<string, unknown> = { ...validBuildOutput };
    const oldPlan: Record<string, unknown> = { ...validBuildOutput.plan };
    delete old.neededPackages;
    delete old.neededGoModules;
    delete oldPlan.packages;
    const parsed = BuildOutput.parse({ ...old, plan: oldPlan });
    expect(parsed.plan.packages).toEqual([]);
    expect(parsed.neededPackages).toEqual([]);
    expect(parsed.neededGoModules).toEqual([]);
  });

  it("GivenAResultWrittenBeforeDeletePaths_WhenParsed_ThenTheyDefaultToEmpty", () => {
    const old: Record<string, unknown> = { ...validBuildOutput };
    delete old.deletePaths;
    expect(BuildOutput.parse(old).deletePaths).toEqual([]);
  });

  it("GivenMoreDeletePathsThanTheCap_WhenParsed_ThenItIsRejected", () => {
    const deletePaths = Array.from({ length: BUILD_LIMITS.maxDeletes + 1 }, (_, i) => `f${i}`);
    expect(BuildOutput.safeParse({ ...validBuildOutput, deletePaths }).success).toBe(false);
  });

  it("GivenAnUnknownField_WhenParsed_ThenItIsRejected", () => {
    expect(BuildOutput.safeParse({ ...validBuildOutput, merge: true }).success).toBe(false);
  });
});
