import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findingPath,
  isPlatformFinding,
  platformPaths,
  readPlatformContext,
} from "./review-platform.mjs";

const manifest = {
  source: "albernhagen/andy-intelligence",
  managed: [{ path: "scripts/eslint-split.mjs" }, { path: ".github/workflows/ci.yml" }, {}],
};

describe("platformPaths", () => {
  it("GivenAManagedRepo_WhenRead_ThenItIsTheManifestsManagedList", () => {
    expect([...platformPaths(manifest, "someone/medi")]).toEqual([
      "scripts/eslint-split.mjs",
      ".github/workflows/ci.yml",
    ]);
  });

  it("GivenThePlatformsOwnRepoOrNoManifest_WhenRead_ThenNothingIsPlatformManaged", () => {
    expect(platformPaths(manifest, "Albernhagen/Andy-Intelligence").size).toBe(0);
    expect(platformPaths(null, "someone/medi").size).toBe(0);
    expect(platformPaths({ managed: manifest.managed }, "someone/medi").size).toBe(0);
  });
});

describe("isPlatformFinding", () => {
  const context = {
    platform: new Set(["scripts/eslint-split.mjs"]),
    changed: new Set(["src/a.ts"]),
  };

  it("GivenAFindingOnAnUnchangedPlatformFile_WhenChecked_ThenTrue", () => {
    for (const file of [
      "scripts/eslint-split.mjs",
      "./scripts/eslint-split.mjs:40",
      "/scripts/eslint-split.mjs",
    ]) {
      expect(isPlatformFinding({ file }, context)).toBe(true);
    }
  });

  it("GivenAChangedOrOwnFileOrNoFileOrNoContext_WhenChecked_ThenFalse", () => {
    const changed = { ...context, changed: new Set(["scripts/eslint-split.mjs"]) };
    expect(isPlatformFinding({ file: "scripts/eslint-split.mjs" }, changed)).toBe(false);
    expect(isPlatformFinding({ file: "src/a.ts" }, context)).toBe(false);
    expect(isPlatformFinding({ file: null }, context)).toBe(false);
    expect(isPlatformFinding({ file: "scripts/eslint-split.mjs" }, null)).toBe(false);
  });

  it("GivenACriticalOrHighFindingOnAnUnchangedPlatformFile_WhenChecked_ThenItStillCounts", () => {
    for (const severity of ["critical", "high"]) {
      expect(isPlatformFinding({ file: "scripts/eslint-split.mjs", severity }, context)).toBe(
        false,
      );
    }
    expect(
      isPlatformFinding({ file: "scripts/eslint-split.mjs", severity: "medium" }, context),
    ).toBe(true);
  });

  it("GivenOddFileValues_WhenNormalized_ThenOnlyTheRepoPathIsLeft", () => {
    expect(findingPath(" ./a/b.ts:3-9 ")).toBe("a/b.ts");
    expect(findingPath(42)).toBe("");
  });
});

describe("readPlatformContext", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-platform-"));
  const manifestFile = join(dir, "manifest.json");
  const changedFile = join(dir, "changed.txt");
  writeFileSync(manifestFile, JSON.stringify(manifest));

  it("GivenAManagedRepoAndItsChangedFiles_WhenRead_ThenBothSetsAreFilled", () => {
    writeFileSync(changedFile, "src/a.ts\n\n.github/workflows/ci.yml\n");
    const context = readPlatformContext({ manifestFile, changedFile, repo: "someone/medi" });
    expect(context?.platform.size).toBe(2);
    expect([...(context?.changed ?? [])]).toEqual(["src/a.ts", ".github/workflows/ci.yml"]);
  });

  it("GivenAnEmptyOrMissingChangedList_WhenRead_ThenNoContext", () => {
    writeFileSync(changedFile, "\n");
    expect(readPlatformContext({ manifestFile, changedFile, repo: "someone/medi" })).toBeNull();
    expect(
      readPlatformContext({ manifestFile, changedFile: join(dir, "none"), repo: "someone/medi" }),
    ).toBeNull();
    expect(readPlatformContext({ manifestFile: "", changedFile, repo: "someone/medi" })).toBeNull();
  });

  it("GivenThePlatformsOwnRepo_WhenRead_ThenNoContext", () => {
    writeFileSync(changedFile, "src/a.ts\n");
    expect(
      readPlatformContext({ manifestFile, changedFile, repo: "albernhagen/andy-intelligence" }),
    ).toBeNull();
  });
});
