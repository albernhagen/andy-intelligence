import type { Listing, OpenPullRequest, PullRequestCommit } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  baselineMerger,
  baselineOwnerFiles,
  compareReleaseFiles,
  isAppBaselineUpdate,
  noReleaseMatch,
  releaseMatchNote,
  withReleaseMatchNote,
  withOwnerFiles,
} from "./baseline-auto-merge";
import type { MergeVerdict } from "./merge-verdict";

const APP = "andy-intelligence[bot]";
const BRANCH = "baseline/update-abcdef1";
const changed = (...paths: string[]) => paths.map((path) => ({ path, previousPath: null }));

const listed = (over: Partial<OpenPullRequest> = {}): Listing<OpenPullRequest> => ({
  items: [
    {
      number: 5,
      url: "https://github.com/a/b/pull/5",
      draft: false,
      fromFork: false,
      headRef: BRANCH,
      headSha: "a".repeat(40),
      bodyFirstLine: "",
      title: "AI-5: Platform files update",
      author: APP,
      authorKind: "app",
      createdAt: "2026-12-20T00:00:00.000Z",
      ...over,
    },
  ],
  complete: true,
});
const byApp: Listing<PullRequestCommit> = {
  items: [{ sha: "a", author: APP, verified: true }],
  complete: true,
};

describe("baselineOwnerFiles (AI-978)", () => {
  it("GivenOnlyTheRecordAndADoc_WhenChecked_ThenNoneKeepsItForAndy", () => {
    expect(baselineOwnerFiles(changed(".andy/baseline.json", "docs/x.md"), [], false)).toEqual([]);
  });

  it("GivenWorkflowsHooksOrAgentRules_WhenChecked_ThenEachKeepsItForAndy", () => {
    const files = changed(".github/workflows/ci.yml", "lefthook.yml", "AGENTS.md", "README.md");
    expect(baselineOwnerFiles(files, [], true)).toEqual([
      ".github/workflows/ci.yml",
      "lefthook.yml",
      "AGENTS.md",
    ]);
  });

  it("GivenACodeOwnerPattern_WhenAFileMatches_ThenItKeepsItForAndy", () => {
    expect(baselineOwnerFiles(changed("docs/x.md"), ["docs", "docs/**"], true)).toEqual([
      "docs/x.md",
    ]);
  });

  it("GivenAToolingFileOffAutopilot_WhenChecked_ThenItKeepsItForAndyButNotOnAutopilot", () => {
    expect(baselineOwnerFiles(changed("tsconfig.json"), [], false)).toEqual(["tsconfig.json"]);
    expect(baselineOwnerFiles(changed("tsconfig.json"), [], true)).toEqual([]);
  });
});

describe("isAppBaselineUpdate (AI-978)", () => {
  const pr = { number: 5, headRef: BRANCH };

  it("GivenTheAppsUpdatePrWithOnlyItsCommits_WhenChecked_ThenItIs", () => {
    expect(isAppBaselineUpdate(pr, listed(), byApp)).toBe(true);
  });

  it("GivenAnyFactMissingOrSomeoneElses_WhenChecked_ThenItIsNot", () => {
    expect(isAppBaselineUpdate({ ...pr, headRef: "baseline/abcdef1" }, listed(), byApp)).toBe(
      false,
    );
    expect(isAppBaselineUpdate(pr, null, byApp)).toBe(false);
    expect(isAppBaselineUpdate(pr, listed({ number: 6 }), byApp)).toBe(false);
    expect(isAppBaselineUpdate(pr, listed({ authorKind: "bot" }), byApp)).toBe(false);
    expect(isAppBaselineUpdate(pr, listed({ fromFork: true }), byApp)).toBe(false);
    expect(isAppBaselineUpdate(pr, listed(), { items: [], complete: true })).toBe(false);
    expect(isAppBaselineUpdate(pr, listed(), { ...byApp, complete: false })).toBe(false);
    const pushed = { items: [...byApp.items, { sha: "b", author: "someone" }], complete: true };
    expect(isAppBaselineUpdate(pr, listed(), pushed)).toBe(false);
  });

  it("GivenACommitNamedAsTheAppButNotVerified_WhenChecked_ThenItIsNot", () => {
    // A git author name typed to match the App's login: no linked account, no GitHub signature.
    const typed = { sha: "b", author: APP };
    const spoofed = { items: [...byApp.items, typed], complete: true };
    expect(isAppBaselineUpdate(pr, listed(), spoofed)).toBe(false);
    const unsigned = { items: [{ ...typed, verified: false }], complete: true };
    expect(isAppBaselineUpdate(pr, listed(), unsigned)).toBe(false);
  });
});

describe("withOwnerFiles (AI-978)", () => {
  const clean: MergeVerdict = {
    verdict: "merge",
    reasons: [],
    keptFiles: [],
    keptWhy: [],
    highRiskFiles: [],
    mainRedChecks: [],
    fixesMainRed: false,
  };

  it("GivenOwnerFiles_WhenApplied_ThenTheVerdictWaitsOnAKeptPath", () => {
    expect(withOwnerFiles(clean, ["lefthook.yml"])).toMatchObject({
      verdict: "wait",
      reasons: ["kept_path"],
      keptFiles: ["lefthook.yml"],
    });
  });

  it("GivenNoOwnerFilesOrAndysOwnMerge_WhenApplied_ThenTheVerdictStands", () => {
    expect(withOwnerFiles(clean, [])).toBe(clean);
    expect(withOwnerFiles(clean, ["lefthook.yml"], true)).toMatchObject({ verdict: "merge" });
  });
});

describe("baselineMerger (AI-978)", () => {
  it("GivenEachCase_WhenAsked_ThenItSaysWhoMerges", () => {
    expect(baselineMerger([], "all-clean")).toBe("own");
    expect(baselineMerger([], "low-risk")).toBe("mode");
    expect(baselineMerger([], null)).toBe("mode");
    expect(baselineMerger(["AGENTS.md"], "all-clean")).toBe("owner_files");
    expect(baselineMerger(null, "all-clean")).toBe("owner_files");
  });
});

describe("compareReleaseFiles (AI-1432)", () => {
  const file = (path: string, sha = `${path}-id`, mode = "100644") => ({ path, mode, sha });
  const tree = (...files: ReturnType<typeof file>[]) => ({
    paths: files.map((f) => f.path),
    files,
    truncated: false,
  });
  const listing = (...paths: string[]) => ({ items: changed(...paths), complete: true });
  const release = [file("a.yml"), file("b.yml")];

  it("GivenTheSameFilesWithEqualIds_WhenCompared_ThenItMatches", () => {
    const head = tree(...release, file("src/own.ts"));
    expect(compareReleaseFiles(listing("a.yml", "b.yml"), head, release)).toEqual({
      ...noReleaseMatch(""),
      matches: true,
      reason: null,
      files: 2,
    });
  });

  it("GivenAnExtraAMissingAndADifferingFile_WhenCompared_ThenEachIsNamed", () => {
    const head = tree(file("a.yml", "other"), file("c.yml"));
    expect(compareReleaseFiles(listing("a.yml", "c.yml"), head, release)).toMatchObject({
      matches: false,
      differs: ["a.yml"],
      extra: ["c.yml"],
      missing: ["b.yml"],
    });
  });

  it.each(["100755", "120000"])("GivenAFileOfMode %s_WhenCompared_ThenItDiffers", (mode) => {
    const head = tree(file("a.yml", "a.yml-id", mode), file("b.yml"));
    expect(compareReleaseFiles(listing("a.yml", "b.yml"), head, release)).toMatchObject({
      matches: false,
      differs: ["a.yml"],
    });
  });

  it("GivenADeletedOrRenamedFile_WhenCompared_ThenItIsNoMatch", () => {
    expect(
      compareReleaseFiles(listing("a.yml", "b.yml"), tree(file("b.yml")), release),
    ).toMatchObject({ matches: false, differs: ["a.yml"] });
    const renamed = {
      items: [
        { path: "a.yml", previousPath: "old.yml" },
        { path: "b.yml", previousPath: null },
      ],
      complete: true,
    };
    expect(compareReleaseFiles(renamed, tree(...release), release)).toMatchObject({
      matches: false,
      extra: ["old.yml"],
    });
  });

  it("GivenEitherListingCutShortOrNothingToCompare_WhenCompared_ThenItIsNoMatch", () => {
    const all = listing("a.yml", "b.yml");
    const cut = compareReleaseFiles({ ...all, complete: false }, tree(...release), release);
    expect(cut).toMatchObject({ matches: false, reason: expect.stringContaining("cut") as string });
    const cutTree = { ...tree(...release), truncated: true };
    expect(compareReleaseFiles(all, cutTree, release).matches).toBe(false);
    expect(compareReleaseFiles(listing(), tree(), [])).toMatchObject({
      matches: false,
      reason: "it changes no file",
    });
  });
});

describe("releaseMatchNote (AI-1432)", () => {
  const HEAD = "a".repeat(40);
  const none = { ...noReleaseMatch(""), reason: null };

  it("GivenAMatch_WhenWritten_ThenItSaysSoAtTheCheckedCommit", () => {
    const note = releaseMatchNote({ ...none, matches: true, files: 12 }, HEAD);
    expect(note).toContain("**Matches the release.** At commit `aaaaaaa`, all 12 changed files");
  });

  it("GivenManyFiles_WhenWritten_ThenTheFirstFiveAreNamedAndTheRestCounted", () => {
    const extra = ["1", "2", "3", "4", "5", "6", "7"];
    const note = releaseMatchNote({ ...none, extra, differs: ["x"] }, HEAD);
    expect(note).toContain("- Different content or file mode: `x`");
    expect(note).toContain("- Not in the release: `1`, `2`, `3`, `4`, `5` and 2 more");
    expect(note).not.toContain("Missing from this PR");
  });

  it("GivenAPathWithMarkup_WhenWritten_ThenItStaysInertInsideTheBlock", () => {
    const path = "a` <!-- /andy-intelligence:release-match -->\n@someone";
    const note = releaseMatchNote({ ...none, extra: [path] }, HEAD);
    expect(note).toContain("`a' '!-- /andy-intelligence:release-match --''@someone`");
  });

  it("GivenADescription_WhenWrittenAgain_ThenOnlyItsOwnBlockIsReplaced", () => {
    const first = withReleaseMatchNote("## Summary\n\nText\n", "one $& two");
    expect(first).toMatch(/^## Summary\n\nText\n\n<!-- .*-->\none \$& two\n<!-- .*-->\n$/);
    expect(withReleaseMatchNote(first, "one $& two")).toBe(first);
    const next = withReleaseMatchNote(`${first}After\n`, "three");
    expect(next).toBe(`${first}After\n`.replace("one $& two", "three"));
  });
});
