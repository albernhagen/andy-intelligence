import type { Listing, OpenPullRequest, PullRequestCommit } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  baselineMerger,
  baselineOwnerFiles,
  isAppBaselineUpdate,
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
