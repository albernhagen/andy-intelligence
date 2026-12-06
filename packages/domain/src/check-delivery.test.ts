import type { HeadCheck, Listing, RequiredCheck } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { LAST_CHECK_RECHECK_MS, mayBeAgentBranch, requiredChecksRunning } from "./check-delivery";

const REPO = "owner/repo";
const HEAD = "a".repeat(40);

const noSleep = async () => {};

const check = (name: string, status: HeadCheck["status"], id: number): HeadCheck => ({
  name,
  status,
  conclusion: status === "completed" ? "success" : null,
  sourceId: "15368",
  id,
});

function host(
  checks: Listing<HeadCheck>,
  required: RequiredCheck[] = [
    { name: "test", sourceId: null },
    { name: "lint", sourceId: null },
  ],
) {
  return {
    getRepo: vi.fn(async () => ({
      fullName: REPO,
      defaultBranch: "main",
      private: false,
      url: "https://github.com/owner/repo",
    })),
    listRequiredChecks: vi.fn(async () => required),
    listHeadChecks: vi.fn(async () => checks),
  };
}

describe("mayBeAgentBranch", () => {
  it("GivenABuildAgentsBranch_ThenTrue", () => {
    expect(mayBeAgentBranch("agent/AI-12/run-1")).toBe(true);
  });

  it("GivenAThreadOrHumanBranch_ThenFalse", () => {
    expect(mayBeAgentBranch("claude/project-thread-9lmf7e")).toBe(false);
    expect(mayBeAgentBranch("main")).toBe(false);
  });

  it("GivenNoBranchFromTheHost_ThenTrueSoTheCallerStillLooks", () => {
    expect(mayBeAgentBranch(null)).toBe(true);
    expect(mayBeAgentBranch(undefined)).toBe(true);
  });
});

describe("requiredChecksRunning", () => {
  it("GivenAnotherRequiredCheckInProgress_ThenTrue", async () => {
    const h = host({
      items: [check("test", "completed", 1), check("lint", "in_progress", 2)],
      complete: true,
    });
    expect(await requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(true);
  });

  it("GivenTheListingStillShowsTheDeliverysOwnCheckRunning_ThenItCountsAsFinished", async () => {
    const h = host({
      items: [check("test", "in_progress", 1), check("lint", "completed", 2)],
      complete: true,
    });
    expect(await requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(false);
  });

  it("GivenOnlyANonRequiredCheckRunning_ThenFalse", async () => {
    const h = host({
      items: [check("test", "completed", 1), check("preview", "queued", 3)],
      complete: true,
    });
    expect(await requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(false);
  });

  it("GivenAnIncompleteListingOrNoRules_ThenFalseSoCallersJudgeAsBefore", async () => {
    const partial = host({ items: [check("lint", "in_progress", 2)], complete: false });
    expect(await requiredChecksRunning(partial, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(
      false,
    );
    const noRules = host({ items: [check("lint", "in_progress", 2)], complete: true }, []);
    expect(await requiredChecksRunning(noRules, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(
      false,
    );
    expect(noRules.listHeadChecks).not.toHaveBeenCalled();
  });

  it("GivenAFailedRead_ThenFalse", async () => {
    const h = host({ items: [], complete: true });
    h.listHeadChecks.mockRejectedValue(new Error("rate limited"));
    expect(await requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, noSleep)()).toBe(false);
  });

  it("GivenSeveralHandlersAsk_ThenTheHostIsReadOnce", async () => {
    const h = host({
      items: [check("lint", "in_progress", 2), check("test", "queued", 3)],
      complete: true,
    });
    const running = requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, noSleep);
    await Promise.all([running(), running(), running()]);
    expect(h.listHeadChecks).toHaveBeenCalledOnce();
    expect(h.listHeadChecks).toHaveBeenCalledWith(REPO, HEAD);
  });

  it("GivenTwoLastChecksFinishingTogether_WhenTheListingLags_ThenItLooksAgainAndSeesNoneRunning", async () => {
    const h = host({ items: [], complete: true });
    h.listHeadChecks
      .mockResolvedValueOnce({
        items: [check("test", "completed", 1), check("lint", "in_progress", 2)],
        complete: true,
      })
      .mockResolvedValueOnce({
        items: [check("test", "completed", 1), check("lint", "completed", 2)],
        complete: true,
      });
    const sleep = vi.fn(async () => {});
    expect(await requiredChecksRunning(h, REPO, { id: "1", headSha: HEAD }, sleep)()).toBe(false);
    expect(sleep).toHaveBeenCalledWith(LAST_CHECK_RECHECK_MS);
    expect(h.listHeadChecks).toHaveBeenCalledTimes(2);
  });

  it("GivenSeveralOtherChecksRunning_ThenItDoesNotLookAgain", async () => {
    const h = host(
      {
        items: [
          check("test", "in_progress", 1),
          check("lint", "queued", 2),
          check("e2e", "queued", 3),
        ],
        complete: true,
      },
      [
        { name: "test", sourceId: null },
        { name: "lint", sourceId: null },
        { name: "e2e", sourceId: null },
      ],
    );
    const sleep = vi.fn(async () => {});
    expect(await requiredChecksRunning(h, REPO, { id: "9", headSha: HEAD }, sleep)()).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
    expect(h.listHeadChecks).toHaveBeenCalledOnce();
  });
});
