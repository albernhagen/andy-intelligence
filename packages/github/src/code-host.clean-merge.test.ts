import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";

// AI-1571: what `closeProposal` and `appOnlyHead` make of a merge commit someone else added.

const NAME = "albernhagen/andy-intelligence";
const R = `/repos/${NAME}`;
const APP = "andy-intelligence[bot]";
const [BASE, OURS, THEIRS, MERGE] = ["b", "1", "2", "a"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
  string,
];

const blobSha = (text: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");

/** A tree as its files' text by path; `[text, mode]` sets another mode than a plain file's. */
type Files = Record<string, string | [text: string, mode: string]>;

const entriesOf = (files: Files) =>
  Object.entries(files).map(([path, file]) => {
    const [text, mode] = typeof file === "string" ? [file, "100644"] : file;
    return { path, mode, type: "blob", sha: blobSha(text) };
  });

const lines = (...all: string[]) => `${all.join("\n")}\n`;
const SHARED = lines("one", "two", "three", "four", "five", "six", "seven");
const SHARED_OURS = SHARED.replace("one", "ONE");
const SHARED_THEIRS = SHARED.replace("six\n", "six\nsix and a half\n");
const SHARED_MERGED = SHARED_OURS.replace("six\n", "six\nsix and a half\n");
const OURS_PATCH = "@@ -1,4 +1,4 @@\n-one\n+ONE\n two\n three\n four";
const THEIRS_PATCH = "@@ -4,4 +4,5 @@ three\n four\n five\n six\n+six and a half\n seven";

const base: Files = { "app.ts": "app 1", "main.ts": "main 1", "gone.ts": "x", "shared.ts": SHARED };
const ours: Files = { ...base, "app.ts": "app 2", "new.ts": "new" };
const theirs: Files = { "app.ts": "app 1", "main.ts": "main 2", "shared.ts": SHARED };
const merged: Files = { ...theirs, "app.ts": "app 2", "new.ts": "new" };
const without = (files: Files, path: string): Files =>
  Object.fromEntries(Object.entries(files).filter(([p]) => p !== path));

/** `count` files that both sides changed in different places, so each merges cleanly. */
function manyBoth(count: number): Pick<Scene, "base" | "ours" | "theirs" | "merge"> {
  const paths = Array.from({ length: count }, (_, i) => `shared-${i}.ts`);
  const all = (text: string) => Object.fromEntries(paths.map((p) => [p, text]));
  return {
    base: { ...base, ...all(SHARED) },
    ours: { ...ours, ...all(SHARED_OURS) },
    theirs: { ...theirs, ...all(SHARED_THEIRS) },
    merge: { ...merged, ...all(SHARED_MERGED) },
  };
}
/** Both sides changed `shared.ts`, in different places. */
const both = {
  ours: { ...ours, "shared.ts": SHARED_OURS },
  theirs: { ...theirs, "shared.ts": SHARED_THEIRS },
  merge: { ...merged, "shared.ts": SHARED_MERGED },
};

interface Scene {
  base: Files;
  ours: Files;
  theirs: Files;
  merge: Files;
  parents: string[];
  /** GitHub's compare of the merged-in parent with the default branch. */
  onMain: string;
  oursPatch: string | undefined;
  theirsPatch: string | undefined;
  routes: Parameters<typeof fakeGitHub>[0];
}

/** A PR with the App's commit, then a merge commit by a person; counts the writes made. */
function scene(over: Partial<Scene> = {}) {
  const s: Scene = {
    base,
    ours,
    theirs,
    merge: merged,
    parents: [OURS, THEIRS],
    onMain: "ahead",
    oursPatch: OURS_PATCH,
    theirsPatch: THEIRS_PATCH,
    routes: {},
    ...over,
  };
  const writes: string[] = [];
  const write = (name: string) => () => {
    writes.push(name);
    return json(200, {});
  };
  const tree = (files: Files) => () => json(200, { tree: entriesOf(files), truncated: false });
  const compare = (files: Files, patch: string | undefined) => () =>
    json(200, {
      status: "diverged",
      merge_base_commit: { sha: BASE },
      files: entriesOf(files)
        .filter((f) => f.path.startsWith("shared"))
        .map((f) => ({ filename: f.path, sha: f.sha, status: "modified", patch })),
    });
  const fetch = fakeGitHub({
    ...installed,
    [`GET ${R}/pulls/12`]: () =>
      json(200, {
        number: 12,
        state: "open",
        head: { ref: "agent/AI-1/r1", label: "albernhagen:agent/AI-1/r1", sha: MERGE },
      }),
    [`GET ${R}/pulls/12/commits`]: () =>
      json(200, [
        { sha: OURS, author: { login: APP }, commit: {}, parents: [{ sha: BASE }] },
        {
          sha: MERGE,
          author: { login: "albernhagen" },
          commit: {},
          parents: s.parents.map((sha) => ({ sha })),
        },
      ]),
    [`GET ${R}/compare/${THEIRS}...main`]: () => json(200, { status: s.onMain }),
    [`GET ${R}/compare/${THEIRS}...${OURS}`]: compare(s.ours, s.oursPatch),
    [`GET ${R}/compare/${OURS}...${THEIRS}`]: compare(s.theirs, s.theirsPatch),
    [`GET ${R}/git/trees/${BASE}`]: tree(s.base),
    [`GET ${R}/git/trees/${OURS}`]: tree(s.ours),
    [`GET ${R}/git/trees/${THEIRS}`]: tree(s.theirs),
    [`GET ${R}/git/trees/${MERGE}`]: tree(s.merge),
    [`GET ${R}/git/blobs/${blobSha(SHARED)}`]: () =>
      json(200, { content: Buffer.from(SHARED).toString("base64"), encoding: "base64" }),
    [`POST ${R}/issues/12/comments`]: write("comment"),
    [`PATCH ${R}/pulls/12`]: write("close"),
    [`DELETE ${R}/git/refs/heads/agent/AI-1/r1`]: write("delete"),
    ...s.routes,
  });
  return { fetch, writes };
}

describe("a merge of the default branch on the App's pull request (AI-1571)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it.each<[string, Partial<Scene>]>([
    ["EachFileChangedOnOneSide", {}],
    ["TheParentsTheOtherWayRound", { parents: [THEIRS, OURS] }],
    ["TheDefaultBranchStillAtThatCommit", { onMain: "identical" }],
    ["OneFileChangedOnBothSidesInDifferentPlaces", both],
    ["TenFilesChangedOnBothSides", manyBoth(10)],
  ])("GivenACleanMergeWith%s_WhenClosed_ThenThePrCloses", async (_name, over) => {
    const { fetch, writes } = scene(over);
    expect(await host(fetch).closeProposal(NAME, 12, MERGE, "x")).toBe(true);
    expect(await host(fetch).appOnlyHead(NAME, 12)).toBe(MERGE);
    expect(writes).toEqual(["comment", "close", "delete"]);
  });

  const truncated = () => json(200, { tree: entriesOf(merged), truncated: true });
  it.each<[string, Partial<Scene>]>([
    // A person's work in the merge commit.
    ["AFileEditedByHand", { merge: { ...merged, "app.ts": "app 3" } }],
    ["AFileAddedByHand", { merge: { ...merged, "extra.ts": "extra" } }],
    ["AFileDroppedByHand", { merge: { ...merged, "new.ts": "other" } }],
    ["AFileModeChangedByHand", { merge: { ...merged, "app.ts": ["app 2", "100755"] } }],
    ["MainsChangeLeftOut", { merge: { ...merged, "main.ts": "main 1" } }],
    [
      "AHandEditInAFileBothSidesChanged",
      { ...both, merge: { ...both.merge, "shared.ts": SHARED_MERGED.replace("two", "2") } },
    ],
    [
      "AResolvedConflict",
      {
        ours: { ...ours, "shared.ts": SHARED.replace("one", "ONE") },
        theirs: { ...theirs, "shared.ts": SHARED.replace("one", "1") },
        merge: { ...merged, "shared.ts": SHARED.replace("one", "1") },
        theirsPatch: "@@ -1,4 +1,4 @@\n-one\n+1\n two\n three\n four",
      },
    ],
    // Deleted on one side and changed on the other: a person chose which to keep.
    ["ThePrsDeleteDroppedForMainsChange", { ours: without(ours, "main.ts") }],
    [
      "MainsChangeDroppedForThePrsDelete",
      { ours: without(ours, "main.ts"), merge: without(merged, "main.ts") },
    ],
    ["MainsDeleteDroppedForThePrsChange", { theirs: without(theirs, "app.ts") }],
    [
      "ThePrsChangeDroppedForMainsDelete",
      { theirs: without(theirs, "app.ts"), merge: without(merged, "app.ts") },
    ],
    // Not a merge of the default branch.
    ["AnotherBranchMergedIn", { onMain: "diverged" }],
    ["NoParentOnThePullRequest", { parents: ["9".repeat(40), THEIRS] }],
    ["OnlyOneParent", { parents: [OURS] }],
    ["AThirdParent", { parents: [OURS, THEIRS, "9".repeat(40)] }],
    // Can't tell.
    ["NoPatchForAFileBothSidesChanged", { ...both, oursPatch: undefined }],
    ["APatchCutShort", { ...both, theirsPatch: "@@ -4,4 +4,4 @@\n four\n five\n six\n seven" }],
    ["ATreeCutShort", { routes: { [`GET ${R}/git/trees/${MERGE}`]: truncated } }],
    ["AnUnknownCommit", { routes: { [`GET ${R}/git/trees/${THEIRS}`]: () => json(404, {}) } }],
    ["AFailedRead", { routes: { [`GET ${R}/git/trees/${BASE}`]: () => json(502, {}) } }],
  ])("GivenAMergeWith%s_WhenClosed_ThenRefusedAndNothingWritten", async (_name, over) => {
    const { fetch, writes } = scene(over);
    expect(await host(fetch).closeProposal(NAME, 12, MERGE, "x")).toBe(false);
    expect(await host(fetch).appOnlyHead(NAME, 12)).toBeNull();
    expect(writes).toEqual([]);
  });

  it("GivenMoreFilesChangedOnBothSidesThanTheCap_WhenClosed_ThenRefusedWithoutReadingThem", async () => {
    const { fetch, writes } = scene(manyBoth(11));
    expect(await host(fetch).closeProposal(NAME, 12, MERGE, "x")).toBe(false);
    expect(await host(fetch).appOnlyHead(NAME, 12)).toBeNull();
    expect(writes).toEqual([]);
    const reads = fetch.mock.calls.map(([u]) => new URL(u).pathname);
    expect(reads.filter((p) => p.includes("/blobs/"))).toEqual([]);
  });

  it("GivenMoreMergesThanTheCap_WhenClosed_ThenRefusedWithoutReadingThem", async () => {
    const shas = Array.from({ length: 6 }, (_, i) => String(i + 3).repeat(40));
    const { fetch, writes } = scene({
      routes: {
        [`GET ${R}/pulls/12/commits`]: () =>
          json(
            200,
            shas.map((sha) => ({
              sha,
              author: { login: "albernhagen" },
              commit: {},
              parents: [{ sha: OURS }, { sha: THEIRS }],
            })),
          ),
      },
    });
    expect(await host(fetch).closeProposal(NAME, 12, shas[5]!, "x")).toBe(false);
    expect(writes).toEqual([]);
    const reads = fetch.mock.calls.map(([u]) => new URL(u).pathname);
    expect(reads.filter((p) => p.includes("/compare/") || p.includes("/trees/"))).toEqual([]);
  });

  it("GivenAnUnknownPrOrRepo_WhenItsAppOnlyHeadIsRead_ThenNull", async () => {
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${R}/pulls/13/commits`]: () => json(404, { message: "Not Found" }),
      "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
    });
    expect(await host(fetch).appOnlyHead(NAME, 13)).toBeNull();
    expect(await host(fetch).appOnlyHead("albernhagen/other", 1)).toBeNull();
  });
});
