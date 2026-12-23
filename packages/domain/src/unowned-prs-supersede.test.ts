import type { ChangedPatch, Listing } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  isNewer,
  manifestBumps,
  onMainComment,
  replacedComment,
  supersedes,
  versionNumbers,
} from "./unowned-prs-supersede";

const file = (path: string, patch: string | null, previousPath: string | null = null) => ({
  path,
  previousPath,
  patch,
});
const npm = (name: string, from: string, to: string) =>
  `@@ -10,7 +10,7 @@\n   "dependencies": {\n-    "${name}": "${from}",\n+    "${name}": "${to}",\n     "zod": "^4.0.0"`;
const listing = (...items: ChangedPatch[]): Listing<ChangedPatch> => ({ items, complete: true });
const lock = file("pnpm-lock.yaml", null);

describe("versions", () => {
  it("GivenPlainAndOtherVersions_WhenRead_ThenOnlyPlainDottedNumbersCompare", () => {
    expect(versionNumbers("^1.2.3")).toEqual([1, 2, 3]);
    expect(versionNumbers("v0.21.0")).toEqual([0, 21, 0]);
    expect(versionNumbers("pnpm@9.1.0")).toEqual([9, 1, 0]);
    expect(versionNumbers("1.2.3-rc.1")).toBeNull();
    expect(versionNumbers("workspace:*")).toBeNull();
    expect(versionNumbers(">=1.2.3")).toBeNull();
    expect(isNewer("^1.10.0", "^1.9.9")).toBe(true);
    expect(isNewer("1.2", "1.2.0")).toBe(false);
    expect(isNewer("1.2.0", "1.3.0")).toBe(false);
    expect(isNewer("v1.0.0-0.2024", "v0.9.0")).toBeNull();
  });
});

describe("manifestBumps", () => {
  it("GivenNpmAndGoManifests_WhenRead_ThenEachChangedEntryIsABump", () => {
    const go =
      "@@ -3,4 +3,4 @@\n require (\n-\tgolang.org/x/net v0.20.0\n+\tgolang.org/x/net v0.21.0\n )";
    const bumps = manifestBumps([
      file("apps/web/package.json", npm("vite", "^7.1.0", "^7.2.0")),
      file("go.mod", go),
      lock,
    ]);
    expect(Object.fromEntries(bumps!)).toEqual({
      "apps/web/package.json\0vite": { from: "^7.1.0", to: "^7.2.0" },
      "go.mod\0golang.org/x/net": { from: "v0.20.0", to: "v0.21.0" },
    });
  });

  it("GivenAnythingItCantRead_WhenRead_ThenNull", () => {
    // No manifest, a missing patch, a rename, a line that isn't an entry, an added dependency.
    expect(manifestBumps([lock])).toBeNull();
    expect(manifestBumps([file("package.json", null)])).toBeNull();
    expect(
      manifestBumps([file("package.json", npm("a", "1", "2"), "old/package.json")]),
    ).toBeNull();
    expect(manifestBumps([file("package.json", '+  "scripts": {')])).toBeNull();
    expect(manifestBumps([file("package.json", '+    "left-pad": "1.0.0",')])).toBeNull();
    // The same name twice on one side must agree.
    const twice = '-    "a": "1.0.0",\n-    "a": "1.1.0",\n+    "a": "2.0.0",';
    expect(manifestBumps([file("package.json", twice)])).toBeNull();
  });
});

describe("supersedes", () => {
  const older = listing(file("package.json", npm("vite", "^7.1.0", "^7.2.0")), lock);

  it("GivenANewerVersionOfTheSameEntriesAndFiles_WhenJudged_ThenItReplacesTheOlder", () => {
    const newer = listing(file("package.json", npm("vite", "^7.1.0", "^7.3.1")), lock);
    expect(supersedes(older, newer)).toBe(true);
    expect(supersedes(newer, older)).toBe(false);
  });

  it("GivenAnythingThatCantBeShown_WhenJudged_ThenNotReplaced", () => {
    const same = listing(file("package.json", npm("vite", "^7.1.0", "^7.2.0")), lock);
    const other = listing(file("package.json", npm("zod", "^4.0.0", "^4.1.0")), lock);
    const fewerFiles = listing(file("package.json", npm("vite", "^7.1.0", "^7.3.1")));
    const prerelease = listing(file("package.json", npm("vite", "^7.1.0", "^8.0.0-beta.1")), lock);
    const grouped = listing(
      file(
        "package.json",
        `${npm("vite", "^7.1.0", "^7.2.0")}\n-    "zod": "4.0.0",\n+    "zod": "4.1.0",`,
      ),
      lock,
    );
    const newer = listing(file("package.json", npm("vite", "^7.1.0", "^7.3.1")), lock);
    expect(supersedes(older, same)).toBe(false);
    expect(supersedes(older, other)).toBe(false);
    expect(supersedes(older, fewerFiles)).toBe(false);
    expect(supersedes(older, prerelease)).toBe(false);
    // A group bump isn't replaced by a newer bump of only one of its entries.
    expect(supersedes(grouped, newer)).toBe(false);
    expect(supersedes({ ...older, complete: false }, newer)).toBe(false);
    expect(supersedes(older, { ...newer, complete: false })).toBe(false);
  });

  it("GivenAClose_WhenCommented_ThenTheCommentSaysWhyAndNamesTheNewerPr", () => {
    expect(onMainComment()).toContain("already on the default branch");
    const text = replacedComment({ number: 12, url: "https://github.com/a/b/pull/12" });
    expect(text).toContain("#12 (https://github.com/a/b/pull/12)");
    expect(text).toContain("same bot");
  });
});
