import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_JOB_MINUTES } from "../packages/domain/src/runs/build-packages.ts";
import { ROOT, WORKFLOW, runContext, stepBlock } from "./executor-workflow-testlib.mjs";

/**
 * AI-1437 (ADR-0707): the workflow side of a build's npm packages: the context job's check of the
 * list (run as written), what the `deps` job may hold, and how the agent job uses its result.
 */

const pkg = { name: "@playwright/test", kind: "dev", workspace: "apps/web", why: "It's\nneeded." };
const build = (packages, over = {}) => ({
  runId: "run1",
  step: "build",
  model: "opus",
  maxTurns: 40,
  prompt: "Project AI. (untrusted text)",
  ticket: { projectId: "ai", key: "AI-3", title: "A story" },
  branch: "agent/AI-3/run1",
  sync: null,
  ...(packages ? { packages } : {}),
  ...over,
});
const jobBlock = (name, next) =>
  WORKFLOW.slice(WORKFLOW.indexOf(`\n  ${name}:\n`), WORKFLOW.indexOf(`\n  ${next}:\n`));
const deps = jobBlock("deps", "agent");

describe("executor context step: packages (AI-1437)", () => {
  it("GivenABuildWithPackages_WhenTheContextIsRead_ThenTheyArePassedOnAsOneLine", () => {
    const list = [pkg, { ...pkg, name: "zod", workspace: "." }];
    const r = runContext(build(list));

    expect(r.status, r.log).toBe(0);
    expect(JSON.parse(r.value("packages"))).toEqual(list);
    expect(runContext(build(null)).value("packages")).toBe("[]");
  });

  it("GivenABadListOrAnotherStep_WhenTheContextIsRead_ThenTheRunIsRefused", () => {
    const bad = [
      [{ ...pkg, name: "zod@3" }],
      [{ ...pkg, name: "git+https://x.test/y" }],
      [{ ...pkg, name: "zod\nx" }],
      [{ ...pkg, workspace: "../x" }],
      [{ ...pkg, workspace: "/etc" }],
      [{ ...pkg, kind: "peer" }],
      Array.from({ length: 6 }, (_, i) => ({ ...pkg, name: `p${i}` })),
      "zod",
    ];
    for (const packages of bad)
      expect(runContext(build(packages)).status, JSON.stringify(packages)).not.toBe(0);
    const refine = build([pkg], { step: "refine", ticket: null, branch: null });
    expect(runContext(refine).status).not.toBe(0);
    expect(runContext(build([pkg], { eval: { baseSha: "a".repeat(40) } })).status).not.toBe(0);
  });
});

describe("the deps job (AI-1437)", () => {
  it("GivenTheJob_WhenRead_ThenItHoldsNoCredentialAndRunsOnlyThePlatformScript", () => {
    expect(deps).toMatch(/\n {4}permissions:\n {6}contents: read\n {4}outputs:/);
    for (const held of ["secrets.", "id-token:", "environment:", "github.token", "GH_TOKEN"])
      expect(deps, held).not.toContain(held);
    expect(deps.match(/persist-credentials: false/g)).toHaveLength(2);
    const runs = [...deps.matchAll(/^\s+run: (.*)$/gm)].map((m) => m[1]);
    expect(runs).toEqual([
      'mv .executor-platform "$RUNNER_TEMP/platform"',
      'WORKSPACE="$GITHUB_WORKSPACE" node "$RUNNER_TEMP/platform/scripts/executor-deps.mjs" resolve',
    ]);
    expect(deps).toContain(`timeout-minutes: ${PACKAGE_JOB_MINUTES}`);
  });

  it("GivenTheAgentJob_WhenRead_ThenItStartsOnTheSameCommitAndNeverAfterAFailedDepsJob", () => {
    const agent = jobBlock("agent", "preview");
    expect(agent).toContain("needs: [context, deps]");
    expect(agent).toContain(
      "(needs.deps.result == 'success' || needs.deps.result == 'skipped') &&",
    );
    expect(stepBlock("Check out the project").join("\n")).toContain(
      "|| needs.deps.outputs.base_sha || github.event.repository.default_branch",
    );
  });

  it("GivenTheAgentJob_WhenRead_ThenPackagesAreAppliedBeforeTheInstallAndCheckedAfterTheAgent", () => {
    const at = (text) => {
      const i = WORKFLOW.indexOf(text);
      expect(i, text).toBeGreaterThan(0);
      return i;
    };
    const order = [
      'cp -a .git "$RUNNER_TEMP/pristine.git"',
      "- name: Apply the resolved packages (build)",
      "- name: Install dependencies (build)",
      "      - name: Claude Code\n        id: claude",
      'executor-deps.mjs" check',
      "git add -A || fail",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("GivenTheSandboxProfile_WhenRead_ThenABuildGetsNoNewWritablePath", () => {
    const profile = JSON.parse(readFileSync(join(ROOT, "platform/executor/profile.json"), "utf8"));
    expect(profile.steps.build.sandbox.filesystem.allowWrite).toEqual(["/tmp/agent"]);
    // The resolved copy the change is compared with is under runner temp, hidden from the sandbox.
    expect(profile.steps.build.sandbox.filesystem.denyRead).toContain("/home/runner/work/_temp");
    expect(stepBlock("Apply the resolved packages (build)").join("\n")).toContain(
      "DEPS: ${{ runner.temp }}/deps",
    );
  });
});
