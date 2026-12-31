import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { globToRegExp } from "./gate-glob";
import { KEPT_PATHS } from "./merge-paths";
import { BUILD_DENIED_GLOBS, deniedPathsNote, deniedTouches } from "./protected-route";

const profile = JSON.parse(
  readFileSync(new URL("../../../platform/executor/profile.json", import.meta.url), "utf8"),
) as { settings: { permissions: { deny: string[] } } };

describe("BUILD_DENIED_GLOBS (AI-1253)", () => {
  it("GivenTheExecutorProfile_WhenCompared_ThenTheListIsItsAnyDepthEditDenies", () => {
    // Same reading as scripts/executor-publish-paths.mjs `deniedGlobs`.
    const fromProfile = profile.settings.permissions.deny
      .map((rule) => /^Edit\(\/\/\*\*\/(.+)\)$/.exec(rule)?.[1])
      .filter((p): p is string => p !== undefined)
      .map((p) => `**/${p}`);
    expect([...BUILD_DENIED_GLOBS].sort()).toEqual(fromProfile.sort());
  });
});

describe("deniedTouches (AI-1253)", () => {
  it("GivenTouches_WhenChecked_ThenOnlyPathsABuildCantEditComeBackOnce", () => {
    expect(
      deniedTouches([
        ".github/CODEOWNERS",
        "template/infra/cloud-run/main.tf",
        "scripts/review-adversarial.mjs",
        ".github/workflows/ci.yml",
        ".github/CODEOWNERS",
        "platform/executor/profile.json",
        "README.md",
      ]),
    ).toEqual([
      ".github/CODEOWNERS",
      "template/infra/cloud-run/main.tf",
      "platform/executor/profile.json",
    ]);
  });

  it("GivenGithubFilesAndSharedActions_WhenChecked_ThenABuildMayEditThemAndAndyMerges", () => {
    // AI-1281 (ADR-0643), AI-1471 (ADR-0731): on purpose; each stays a kept path.
    const paths = [
      ".github/workflows/ci.yml",
      ".github/scripts/check.sh",
      ".github/dependabot.yml",
      ".github/actions/setup/action.yml",
      "template/.github/pull_request_template.md",
      "platform/actions/e2e/action.yml",
      "tools/platform/actions/x/action.yml",
    ];
    expect(deniedTouches(paths)).toEqual([]);
    const kept = KEPT_PATHS.map(globToRegExp);
    expect(paths.filter((p) => !kept.some((re) => re.test(p)))).toEqual([]);
  });

  it("GivenTerraformInAnyFolderButTheTemplates_WhenChecked_ThenABuildMayEditIt", () => {
    // AI-1453 (ADR-0718): on purpose; every one stays a kept path, so Andy merges it.
    expect(deniedTouches(["infra/control-plane/main.tf", "apps/api/infra/main.tf"])).toEqual([]);
    expect(deniedTouches(["infra/.terraform-version"])).toEqual(["infra/.terraform-version"]);
  });

  it("GivenOwnerMergeAndProtectedFilesABuildMayEdit_WhenChecked_ThenNoneComeBack", () => {
    expect(
      deniedTouches([
        "AGENTS.md",
        "platform/procedures/build.md",
        "platform/baseline/manifest.json",
        "packages/domain/src/merge-queue.ts",
        "packages/domain/src/gate.ts",
        "scripts/executor-publish.mjs",
        "package.json",
      ]),
    ).toEqual([]);
  });

  it("GivenManyPaths_WhenTheNoteIsWritten_ThenItNamesFiveAndCountsTheRest", () => {
    const note = deniedPathsNote(["a", "b", "c", "d", "e", "f", "g"]);
    expect(note).toContain("a, b, c, d, e and 2 more");
    expect(note).not.toContain("you");
  });
});
