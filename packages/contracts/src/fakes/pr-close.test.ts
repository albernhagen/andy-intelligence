import { describe, expect, it } from "vitest";
import { InMemoryCodeHost } from "./index";
import { fakeReopen, fakeReverts, fakeSupersession } from "./pr-close";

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

describe("revertPullRequest (AI-947)", () => {
  it("GivenAKnownRepo_WhenReverted_ThenANewPrIsRecorded_AndAnUnknownRepoReadsNull", async () => {
    const h = host();
    const pr = await h.revertPullRequest(REPO, 7, { title: "T", body: "B" });
    expect(pr).toEqual({
      number: 4001,
      url: `https://github.com/${REPO}/pull/4001`,
      branch: "revert-7",
    });
    expect(fakeReverts(h)).toEqual([{ fullName: REPO, number: 7, title: "T", body: "B" }]);
    expect(await h.revertPullRequest("o/none", 7, { title: "T", body: "B" })).toBeNull();
  });
});

describe("reopenPullRequest (AI-1413)", () => {
  it("GivenAClosedPr_WhenReopened_ThenOpenAgain_AndOpenMergedGoneOrUnknownAnswerSo", async () => {
    const h = host();
    expect(await h.reopenPullRequest(REPO, 7, "x")).toBe("open");
    await h.closePullRequest(REPO, 7, HEAD, "Stale");
    fakeReopen(h).branchGone.add(7);
    expect(await h.reopenPullRequest(REPO, 7, "x")).toBe("branch_missing");
    fakeReopen(h).branchGone.clear();
    expect(await h.reopenPullRequest(REPO, 7, "Undo")).toBe("reopened");
    expect((await h.getPullRequest(REPO, 7))?.state).toBe("open");
    expect(fakeReopen(h).reopened).toEqual([{ fullName: REPO, number: 7, comment: "Undo" }]);
    expect(await h.reopenPullRequest(REPO, 8, "x")).toBe("missing");
    expect(await h.reopenPullRequest("a/b", 7, "x")).toBe("missing");
    h.pullRequests.get(7)!.pullRequest.state = "merged";
    expect(await h.reopenPullRequest(REPO, 7, "x")).toBe("merged");
  });
});
