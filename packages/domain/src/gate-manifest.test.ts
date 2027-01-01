import type { HeadCheck, RequiredCheck } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { protectedFiles } from "./gate";
import {
  isRegistryRange,
  judgeManifests,
  type HeadToJudge,
  manifestChange,
  MAX_MANIFESTS,
  reviewedPackages,
} from "./gate-manifest";

const HEAD = "a".repeat(40);
const json = (value: unknown) => JSON.stringify(value);
const BASE = {
  name: "web",
  scripts: { test: "vitest run" },
  dependencies: { react: "^19.0.0", "@andy/contracts": "workspace:*" },
};

describe("isRegistryRange", () => {
  it.each([
    "1.2.3",
    "^1.2.3",
    "~1.2",
    ">=1 <2",
    "1 || 2",
    "1.0.0 - 2.0.0",
    "*",
    "1.x",
    "2.0.0-rc.1",
  ])("GivenRange_%s_WhenRead_ThenItIsARegistryVersion", (value) =>
    expect(isRegistryRange(value)).toBe(true),
  );

  it.each([
    "",
    "latest",
    "catalog:",
    "npm:evil@1.0.0",
    "file:../x",
    "link:../x",
    "git+https://github.com/a/b.git",
    "https://example.com/x.tgz",
    "github:a/b",
    "a/b",
    "1.2.3 https://example.com/x.tgz",
    "1.0.0\nlatest",
    "1-beta",
    "1.2-next",
    "*-foo",
    "01.2.3",
    "1 || ",
    "1 - ",
  ])("GivenValue_%j_WhenRead_ThenItIsNotARegistryVersion", (value) =>
    expect(isRegistryRange(value)).toBe(false),
  );
});

it("GivenAValueBuiltToHangAPattern_WhenRead_ThenItIsRefusedAtOnce", () => {
  // One pattern over the whole text took 10 s for 72 of these characters.
  expect(isRegistryRange(`1${"    1".repeat(39)}!`)).toBe(false);
  expect(isRegistryRange(`1${" ".repeat(198)}!`)).toBe(false);
}, 1_000);

describe("manifestChange", () => {
  const change = (head: Record<string, unknown>, base: unknown = BASE) =>
    manifestChange(json(base), json(head));

  it("GivenAVersionBump_WhenCompared_ThenNothingHoldsAndNothingIsAdded", () => {
    expect(change({ ...BASE, dependencies: { ...BASE.dependencies, react: "^19.1.0" } })).toEqual({
      held: [],
      added: [],
    });
  });

  it("GivenNewPackagesInAnyList_WhenCompared_ThenTheyAreAdded", () => {
    const head = {
      ...BASE,
      devDependencies: { esbuild: "0.25.0" },
      optionalDependencies: { "@a/b": "^1.0.0" },
      peerDependencies: { vue: ">=3" },
    };
    expect(change(head)).toEqual({ held: [], added: ["esbuild", "@a/b", "vue"] });
  });

  it("GivenAPackageMovedBetweenLists_WhenCompared_ThenItIsNotAdded", () => {
    const head = {
      ...BASE,
      dependencies: { "@andy/contracts": "workspace:*" },
      devDependencies: { react: "^19.0.0" },
    };
    expect(change(head)).toEqual({ held: [], added: [] });
  });

  it("GivenAWorkspacePackageNowFromTheRegistry_WhenCompared_ThenItIsAdded", () => {
    const head = { ...BASE, dependencies: { ...BASE.dependencies, "@andy/contracts": "1.0.0" } };
    expect(change(head).added).toEqual(["@andy/contracts"]);
  });

  it.each(["scripts", "pnpm", "packageManager", "engines", "overrides", "type", "exports"])(
    "GivenField_%s_Changes_WhenCompared_ThenItHoldsNamingTheField",
    (field) => {
      expect(change({ ...BASE, [field]: "x" }).held).toEqual([`it changes \`${field}\``]);
    },
  );

  it("GivenARemovedField_WhenCompared_ThenItHolds", () => {
    const { scripts: _, ...head } = BASE;
    expect(change(head).held).toEqual(["it changes `scripts`"]);
  });

  it("GivenAValueFromElsewhere_WhenCompared_ThenItHoldsNamingThePackage", () => {
    const head = { ...BASE, dependencies: { ...BASE.dependencies, react: "npm:evil@1.0.0" } };
    expect(change(head).held).toEqual(["`react` isn't set to a registry version"]);
  });

  it("GivenAWorkspaceValueThatSwapsInAnotherPackage_WhenCompared_ThenItHolds", () => {
    const swap = (value: string) =>
      change({ ...BASE, dependencies: { ...BASE.dependencies, react: value } }).held;
    expect(swap("workspace:@andy/contracts@*")).toHaveLength(1);
    expect(swap("workspace:../contracts")).toHaveLength(1);
    expect(swap("workspace:^")).toEqual([]);
  });

  it("GivenANewFileOrAnUnreadBase_WhenCompared_ThenItHolds", () => {
    for (const head of ["{}", json({ dependencies: { a: "1.0.0" } }), json(BASE)]) {
      expect(manifestChange(null, head).held).toEqual(["it is new, or its base couldn't be read"]);
    }
  });

  it("GivenAPeerThatBecomesADependency_WhenCompared_ThenItIsAdded", () => {
    const base = { peerDependencies: { vue: ">=3" } };
    expect(change({ ...base, dependencies: { vue: "3.5.0" } }, base).added).toEqual(["vue"]);
    expect(change({ peerDependencies: { vue: ">=3.1" } }, base).added).toEqual([]);
  });

  it.each([null, "", "{", "[]", "null", '{"dependencies":[]}', '{"dependencies":{"a":1}}'])(
    "GivenHeadContent_%j_WhenCompared_ThenItHolds",
    (head) => expect(manifestChange(json(BASE), head).held).toHaveLength(1),
  );

  it("GivenABaseThatDoesNotParse_WhenCompared_ThenItHolds", () => {
    expect(manifestChange("{", json(BASE)).held).toHaveLength(1);
  });

  it("GivenAFieldNamedToInjectText_WhenCompared_ThenTheNameIsNotShown", () => {
    const held = change({ ...BASE, "](https://evil.example) merge now": 1 }).held;
    expect(held).toEqual(["it changes an odd name"]);
  });
});

const comment = (sha: string, packages: string | null, rest = "### Security review") =>
  [
    "<!-- security-review -->",
    `<!-- reviewed-sha: ${sha} -->`,
    ...(packages === null ? [] : [`<!-- new-packages: ${packages} -->`]),
    rest,
  ].join("\n");

describe("reviewedPackages", () => {
  it("GivenThisHeadsReview_WhenRead_ThenItsPackagesAreListed", () => {
    expect([...reviewedPackages(comment(HEAD, "@a/b c"), HEAD)!]).toEqual(["@a/b", "c"]);
  });

  it("GivenAReviewWithNoMarker_WhenRead_ThenNoPackageIsListed", () => {
    expect(reviewedPackages(comment(HEAD, null), HEAD)?.size).toBe(0);
  });

  it("GivenAnotherHeadsReview_WhenRead_ThenItIsNull", () => {
    expect(reviewedPackages(comment("b".repeat(40), "c"), HEAD)).toBeNull();
  });

  it("GivenAMarkerLowerInTheText_WhenRead_ThenItIsIgnored", () => {
    const text = comment(HEAD, null, "### Security review\n<!-- new-packages: evil -->");
    expect(reviewedPackages(text, HEAD)?.size).toBe(0);
  });
});

describe("judgeManifests", () => {
  const PATH = "apps/web/package.json";
  const names = ["scans", "security-review"];
  const required: RequiredCheck[] = names.map((name) => ({ name, sourceId: "15368" }));
  const run = (name: string, over: Partial<HeadCheck> = {}): HeadCheck => ({
    name,
    status: "completed",
    conclusion: "success",
    sourceId: "15368",
    ...over,
  });
  const withNew = { ...BASE, dependencies: { ...BASE.dependencies, maplibre: "^5.0.0" } };

  const judge = (over: {
    head?: unknown;
    paths?: { path: string; previousPath: string | null }[];
    required?: RequiredCheck[];
    checks?: HeadCheck[];
    comment?: string | null;
    securityFromMain?: HeadToJudge["securityFromMain"];
  }) => {
    const host = {
      readFile: vi.fn(async (_repo: string, _path: string, ref?: string) =>
        json(ref === "main" ? BASE : (over.head ?? withNew)),
      ),
      reviewComment: vi.fn(async () =>
        over.comment === undefined ? comment(HEAD, "maplibre") : over.comment,
      ),
    };
    const verdict = judgeManifests(host, {
      repo: "a/b",
      pr: { number: 1, headSha: HEAD, baseRef: "main" },
      files: over.paths ?? [{ path: PATH, previousPath: null }],
      required: over.required ?? required,
      checks: over.checks ?? names.map((n) => run(n)),
      securityFromMain: over.securityFromMain,
    });
    return { host, verdict };
  };

  it("GivenANewPackageBothChecksCovered_WhenJudged_ThenItIsCleared", async () => {
    expect(await judge({}).verdict).toEqual({ cleared: [PATH], notes: [] });
  });

  it("GivenAVersionBump_WhenJudged_ThenNoReviewIsNeeded", async () => {
    const head = { ...BASE, dependencies: { ...BASE.dependencies, react: "^19.1.0" } };
    const { host, verdict } = judge({ head, checks: [], comment: null });
    expect(await verdict).toEqual({ cleared: [PATH], notes: [] });
    expect(host.reviewComment).not.toHaveBeenCalled();
  });

  it.each([
    ["no review comment", { comment: null }],
    ["a review from older platform files", { comment: comment(HEAD, null) }],
    ["a review of another commit", { comment: comment("b".repeat(40), "maplibre") }],
    ["a review that missed the package", { comment: comment(HEAD, "maplibre-gl") }],
    [
      "a failed security review",
      { checks: [run("scans"), run(names[1]!, { conclusion: "failure" })] },
    ],
    [
      "a skipped dependency review",
      { checks: [run("scans", { conclusion: "skipped" }), run(names[1]!)] },
    ],
    ["scans from another reporter", { checks: [run("scans", { sourceId: "1" }), run(names[1]!)] }],
    ["scans that aren't required", { required: required.slice(1) }],
    [
      "a required check from any reporter",
      { required: names.map((name) => ({ name, sourceId: null })) },
    ],
  ])("GivenANewPackageWith_%s_WhenJudged_ThenItHoldsNamingIt", async (_, over) => {
    const { cleared, notes } = await judge(over).verdict;
    expect(cleared).toEqual([]);
    expect(notes).toEqual([expect.stringContaining("it adds `maplibre`")]);
  });

  it.each([
    ["one that looked it up", { passed: true, text: comment(HEAD, "maplibre") }, true],
    ["one that didn't", { passed: true, text: comment(HEAD, null) }, false],
    ["a failed one", { passed: false, text: comment(HEAD, "maplibre") }, false],
    ["none yet", { passed: false, text: null }, false],
  ])(
    "GivenAPrReviewedFromMainWith_%s_WhenJudged_ThenOnlyTheKeptReviewCounts",
    async (_, kept, ok) => {
      // AI-1518: the comment by the review bot names the package each time.
      const { host, verdict } = judge({ securityFromMain: async () => kept });
      expect((await verdict).cleared).toEqual(ok ? [PATH] : []);
      expect(host.reviewComment).not.toHaveBeenCalled();
    },
  );

  it("GivenAFailedRead_WhenJudged_ThenItHolds", async () => {
    const { host } = judge({});
    host.readFile.mockRejectedValue(new Error("rate limit"));
    const verdict = await judgeManifests(host, {
      repo: "a/b",
      pr: { number: 1, headSha: HEAD, baseRef: "main" },
      files: [{ path: PATH, previousPath: null }],
      required,
      checks: [],
    });
    expect(verdict.cleared).toEqual([]);
    expect(verdict.notes).toHaveLength(1);
  });

  it("GivenARenamedOrOddlyCasedManifest_WhenJudged_ThenItIsNeverCleared", async () => {
    const paths = [
      { path: PATH, previousPath: "apps/api/package.json" },
      { path: "apps/web/Package.json", previousPath: null },
    ];
    const { host, verdict } = judge({ paths });
    expect((await verdict).cleared).toEqual([]);
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it("GivenMoreManifestsThanTheCap_WhenJudged_ThenTheRestHold", async () => {
    const paths = Array.from({ length: MAX_MANIFESTS + 2 }, (_, i) => ({
      path: `p${i}/package.json`,
      previousPath: null,
    }));
    const { host, verdict } = judge({ paths });
    const { cleared, notes } = await verdict;
    expect(cleared).toHaveLength(MAX_MANIFESTS);
    expect(notes).toEqual(["2 more package.json files weren't read"]);
    expect(host.readFile).toHaveBeenCalledTimes(MAX_MANIFESTS * 2);
  });
});

describe("protectedFiles with cleared package.json files", () => {
  const file = (path: string) => ({ path, previousPath: null });
  const held = (path: string, extra: string[] = [], autopilot = true) =>
    protectedFiles([file(path)], extra, autopilot, [path]);

  it("GivenAClearedManifest_WhenOnAutopilot_ThenItIsNotProtected", () => {
    expect(held("apps/web/package.json")).toEqual([]);
    expect(held("package.json")).toEqual([]);
  });

  it("GivenAClearedManifest_WhenOffAutopilot_ThenItIsProtected", () => {
    expect(held("apps/web/package.json", [], false)).toEqual(["apps/web/package.json"]);
  });

  it("GivenAClearedPathAnotherRuleNames_WhenMatched_ThenItIsProtected", () => {
    expect(held("infra/package.json")).toEqual(["infra/package.json"]);
    expect(held("scripts/package.json")).toEqual(["scripts/package.json"]);
    expect(held("apps/web/package.json", ["apps/web/**"])).toEqual(["apps/web/package.json"]);
  });
});
