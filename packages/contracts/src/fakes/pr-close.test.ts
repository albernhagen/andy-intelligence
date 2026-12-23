import { describe, expect, it } from "vitest";
import { InMemoryCodeHost } from "./index";
import { fakeSupersession } from "./pr-close";

const REPO = "albernhagen/andy-intelligence";
const HEAD = "a".repeat(40);

const host = () => {
  const h = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  h.pullRequests.set(7, {
    pullRequest: {
      number: 7,
      state: "open",
      draft: false,
      title: "x",
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: "dependabot/npm_and_yarn/vite-7",
      headSha: HEAD,
      baseRef: "main",
      url: `https://github.com/${REPO}/pull/7`,
    },
    files: { items: [], complete: true },
    checks: { items: [], complete: true },
    commits: { items: [], complete: true },
  });
  return h;
};

describe("InMemoryCodeHost supersession calls (AI-991)", () => {
  it("GivenSeededAnswers_WhenRead_ThenPatchesAndTheTrialMergeAnswerAsSeeded", async () => {
    const h = host();
    const patches = {
      items: [{ path: "go.mod", previousPath: null, patch: "+x" }],
      complete: true,
    };
    fakeSupersession(h).patches.set(7, patches);
    expect(await h.listChangedPatches(REPO, 7)).toEqual(patches);
    expect(await h.listChangedPatches(REPO, 8)).toEqual({ items: [], complete: true });
    expect(await h.mergeChangesNothing(REPO, 7, HEAD)).toBe(false);
    fakeSupersession(h).changesNothing.set(7, true);
    expect(await h.mergeChangesNothing(REPO, 7, HEAD)).toBe(true);
    // A moved head, an unknown PR or repo: can't be shown.
    expect(await h.mergeChangesNothing(REPO, 7, "b".repeat(40))).toBeNull();
    expect(await h.mergeChangesNothing(REPO, 8, HEAD)).toBeNull();
    expect(await h.mergeChangesNothing("a/b", 7, HEAD)).toBeNull();
  });

  it("GivenAnOpenPr_WhenClosed_ThenOnceAtItsHeadWithTheCommentRecorded", async () => {
    const h = host();
    expect(await h.closePullRequest(REPO, 7, "b".repeat(40), "moved")).toBe(false);
    expect(await h.closePullRequest("a/b", 7, HEAD, "unknown")).toBe(false);
    expect(await h.closePullRequest(REPO, 7, HEAD, "Superseded")).toBe(true);
    expect(await h.closePullRequest(REPO, 7, HEAD, "again")).toBe(false);
    expect(h.closedWithComment).toEqual([{ fullName: REPO, number: 7, comment: "Superseded" }]);
    expect((await h.getPullRequest(REPO, 7))?.state).toBe("closed");
  });
});
