import { describe, expect, it } from "vitest";
import { baseAllowed } from "./executor-publish.mjs";
import { WORKFLOW, runContext } from "./executor-workflow-testlib.mjs";

/**
 * AI-769 removed night launches and the `epic` merge mode, and with them `epic/<KEY>` build bases
 * (AI-122). Every build now starts from and targets the default branch: the context step of
 * `.github/workflows/claude-executor.yml` (run as written by `runContext`) refuses a context that
 * names a base branch, and the publish step refuses any other PR target.
 */

const build = (over = {}) => ({
  runId: "run1",
  step: "build",
  model: "sonnet",
  maxTurns: 50,
  prompt: "Do the ticket.",
  ticket: { projectId: "ai", key: "AI-3", title: "A story" },
  branch: "agent/AI-3/run1",
  sync: null,
  ...over,
});

describe("executor: builds only on the default branch (AI-769)", () => {
  it("GivenNoBaseBranch_WhenTheContextIsRead_ThenTheRunGoesOnWithNoBaseOutput", () => {
    for (const context of [build(), build({ baseBranch: null })]) {
      const r = runContext(context);

      expect(r.status, r.log).toBe(0);
      expect(r.value("base_branch")).toBeUndefined();
    }
  });

  it("GivenAnyBaseBranch_WhenTheContextIsRead_ThenTheRunStopsHere", () => {
    for (const baseBranch of ["epic/AI-1", "main", "epic/AI-1\nmain", 7]) {
      const r = runContext(build({ baseBranch }));

      expect(r.status, String(baseBranch)).not.toBe(0);
      expect(r.value("error")).toContain("unexpected response shape");
    }
  });

  it("GivenTheWorkflow_WhenRead_ThenNoStepReadsABaseBranchOutput", () => {
    expect(WORKFLOW).not.toContain("outputs.base_branch");
    expect(WORKFLOW).not.toContain("epic branch");
  });

  it("GivenAPrTarget_WhenChecked_ThenOnlyTheDefaultBranchIsAllowed", () => {
    expect(baseAllowed({ base: "main", defaultBranch: "main" })).toBe(true);
    for (const base of ["epic/AI-1", "develop", "", undefined]) {
      expect(baseAllowed({ base, defaultBranch: "main" }), String(base)).toBe(false);
    }
    expect(baseAllowed({ base: "main", defaultBranch: "" })).toBe(false);
  });
});
