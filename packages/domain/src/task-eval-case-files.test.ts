import { StartTaskEvalsRequest, TASK_EVAL_LIMITS, type TaskEvalCase } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { parseCase } from "./task-eval-case-files";

const sha = (c: string) => c.repeat(40);

const buildCase = (id: string, over: Partial<TaskEvalCase> = {}) => ({
  id,
  step: "build",
  project: "AI",
  why: "A small build with tests.",
  baseSha: sha("a"),
  knownGoodSha: sha("b"),
  ticket: {
    key: "AI-424",
    title: "Show cost on tickets",
    body: "Body",
    acceptanceCriteria: ["The ticket page shall show its cost."],
    size: "S",
  },
  hiddenTests: ["packages/domain/src/cost.test.ts"],
  ...over,
});

describe("parseCase", () => {
  it("GivenValidCaseText_WhenParsed_ThenTheCaseWithDefaults", () => {
    const out = parseCase("build-ai", JSON.stringify(buildCase("build-ai")));
    expect(out).toMatchObject({ id: "build-ai", case: { fix: null, ticket: { assumptions: [] } } });
  });

  it("GivenBadCaseFiles_WhenParsed_ThenEachSaysWhy", () => {
    expect(parseCase("x", null)).toEqual({ id: "x", problem: "the case file is gone" });
    expect(parseCase("x", "{")).toEqual({ id: "x", problem: "the case file isn't JSON" });
    expect(parseCase("x", JSON.stringify(buildCase("y")))).toEqual({
      id: "x",
      problem: "the case's id isn't its file name",
    });
    expect(parseCase("x", "x".repeat(TASK_EVAL_LIMITS.caseBytes + 1))).toMatchObject({
      problem: expect.stringContaining("bytes"),
    });
    // A fix case must carry its PR; a build case mustn't.
    expect(parseCase("x", JSON.stringify(buildCase("x", { step: "fix" })))).toMatchObject({
      problem: expect.stringContaining("fix"),
    });
    // Hidden test paths stay inside the repo.
    expect(
      parseCase("x", JSON.stringify(buildCase("x", { hiddenTests: ["../etc/passwd"] }))),
    ).toMatchObject({ problem: expect.stringContaining("hiddenTests") });
  });

  it("GivenCaseChecks_WhenParsed_ThenABuildMayNameThemAndARefineMayNot (AI-1154)", () => {
    const checks = ["pnpm exec vitest run packages/domain"];
    expect(parseCase("x", JSON.stringify(buildCase("x", { checks })))).toMatchObject({
      case: { checks },
    });
    expect(parseCase("x", JSON.stringify(buildCase("x")))).toMatchObject({
      case: { checks: null },
    });
    const refine = { ...buildCase("x", { step: "refine", checks }), hiddenTests: [] };
    const withExpect = { ...refine, expect: { acceptanceCriteria: ["It installs."] } };
    expect(parseCase("x", JSON.stringify(withExpect))).toMatchObject({
      problem: expect.stringContaining("checks"),
    });
    expect(
      parseCase("x", JSON.stringify(buildCase("x", { checks: ["pnpm test; rm -rf /"] }))),
    ).toMatchObject({ problem: expect.stringContaining("checks") });
  });
});

describe("StartTaskEvalsRequest (AI-883)", () => {
  it("GivenBranchNames_WhenParsed_ThenOnlyPlainSameRepoBranchesPass", () => {
    const ok = (branch: string) => StartTaskEvalsRequest.safeParse({ branch }).success;
    expect(ok("AI-883/procedures")).toBe(true);
    expect(ok("claude/try.1")).toBe(true);
    // A fork's `owner:branch`, a full ref, and names git refuses.
    for (const bad of [
      "andy:main",
      "refs/heads/x",
      "a..b",
      "a//b",
      "a/",
      "x.lock",
      "/a",
      "",
      "a b",
    ]) {
      expect(ok(bad)).toBe(false);
    }
    expect(StartTaskEvalsRequest.parse({})).toEqual({ cases: [] });
  });
});
