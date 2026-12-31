import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
        ".github/dependabot.yml",
        "template/infra/cloud-run/main.tf",
        "scripts/review-adversarial.mjs",
        ".github/workflows/ci.yml",
        ".github/dependabot.yml",
        ".github/actions/setup/action.yml",
        "README.md",
      ]),
    ).toEqual([
      ".github/dependabot.yml",
      "template/infra/cloud-run/main.tf",
      ".github/actions/setup/action.yml",
    ]);
  });

  it("GivenWorkflowsAndALaterGithubSubfolder_WhenChecked_ThenABuildMayEditBoth", () => {
    // AI-1281 (ADR-0643): on purpose; both stay kept paths, so Andy merges them.
    expect(deniedTouches([".github/workflows/ci.yml", ".github/scripts/check.sh"])).toEqual([]);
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
