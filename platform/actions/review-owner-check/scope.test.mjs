import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KEPT_PATHS } from "../../../packages/domain/src/merge-paths.ts";
import { SECRETS_CHECK_PATHS } from "../../../packages/domain/src/run-gate.ts";
import { changedPaths, globToRegExp, guarded, guardedGlobs } from "./scope.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path) => readFileSync(join(root, path), "utf8");
const REVIEW_WORKFLOWS = [
  ".github/workflows/security-review.yml",
  ".github/workflows/adversarial-review.yml",
  ".github/workflows/review-dispatch.yml",
  ".github/workflows/review-dispatch-run.yml", // AI-1433: runs scripts straight from the workflow
];

/** Local files a review workflow runs: its local actions and the scripts they start, imports followed. */
function executedFiles() {
  const files = new Set(REVIEW_WORKFLOWS);
  const scripts = [];
  for (const wf of REVIEW_WORKFLOWS) {
    for (const [, path] of read(wf).matchAll(/node (?:"\$PLATFORM\/)?(scripts\/[\w.-]+\.mjs)/g))
      scripts.push(path);
    // A local action in any folder; a called workflow is listed in REVIEW_WORKFLOWS itself.
    for (const [, dir] of read(wf).matchAll(/uses:\s*\.\/(?!\.github\/workflows\/)(\S+)/g)) {
      const action = `${dir}/action.yml`;
      files.add(action);
      const text = read(action);
      for (const [, path] of text.matchAll(/(scripts\/[\w.-]+\.mjs)/g)) scripts.push(path);
      for (const [, name] of text.matchAll(/\$GITHUB_ACTION_PATH\/([\w.-]+\.(?:mjs|json))/g))
        scripts.push(`${dir}/${name}`);
    }
  }
  while (scripts.length > 0) {
    const file = normalize(scripts.pop());
    if (files.has(file)) continue;
    files.add(file);
    if (!file.endsWith(".mjs")) continue;
    for (const [, rel] of read(file).matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g))
      scripts.push(join(dirname(file), rel));
  }
  return [...files].sort();
}

describe("review owner check scope", () => {
  it("GivenNameStatusLines_WhenParsed_ThenRenamesCountUnderBothNames", () => {
    expect(changedPaths("M\ta.ts\nR100\tscripts/review-gate.mjs\tscripts/x.mjs\n")).toEqual([
      "a.ts",
      "scripts/review-gate.mjs",
      "scripts/x.mjs",
    ]);
  });

  it("GivenChangedPaths_WhenGuarded_ThenOnlyFilesAReviewJobRunsAreListed", () => {
    expect(
      guarded([
        ".github/workflows/ci.yml",
        "platform/actions/agent-review-prepare/action.yml",
        "scripts/review-carry.mjs",
        "scripts/git-env.mjs",
        ".claude/settings.json",
        ".mcp.json",
        "src/CODEOWNERS",
        "AGENTS.md",
        "infra/main.tf",
        ".claude/skills/x/SKILL.md",
        "packages/domain/src/gate.ts",
      ]),
    ).toEqual([
      ".github/workflows/ci.yml",
      "platform/actions/agent-review-prepare/action.yml",
      "scripts/review-carry.mjs",
      "scripts/git-env.mjs",
      ".claude/settings.json",
      ".mcp.json",
      "src/CODEOWNERS",
    ]);
  });

  it("GivenGlobs_WhenConverted_ThenStarsStayInOneSegment", () => {
    expect(globToRegExp("scripts/review-*").test("scripts/review-gate.mjs")).toBe(true);
    expect(globToRegExp("scripts/review-*").test("scripts/review-x/y.mjs")).toBe(false);
    expect(globToRegExp("**/CODEOWNERS").test("CODEOWNERS")).toBe(true);
  });

  it("GivenPathsJson_WhenRead_ThenItIsTheControlPlanesList", () => {
    expect(guardedGlobs()).toEqual(SECRETS_CHECK_PATHS);
  });

  it("GivenTheGuardedList_WhenCheckedAgainstKeptPaths_ThenEveryEntryWaitsForAndy", () => {
    const kept = (p) => KEPT_PATHS.includes(p) || KEPT_PATHS.includes(`**/${p}`);
    expect(SECRETS_CHECK_PATHS.filter((p) => !kept(p))).toEqual([]);
  });

  it("GivenTheReviewWorkflows_WhenTheirFilesAreFollowed_ThenTheListGuardsEachOne", () => {
    const files = executedFiles();
    expect(files).toContain("scripts/git-env.mjs");
    expect(files).toContain("scripts/review-dispatch.mjs");
    expect(files).toContain("platform/actions/review-owner-check/scope.mjs");
    expect(files.filter((f) => guarded([f]).length === 0)).toEqual([]);
  });
});
