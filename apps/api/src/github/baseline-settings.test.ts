import { InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BaselineSettingsService } from "./baseline-settings";
import { BASELINE_SOURCE } from "./registration";

const OWNER = "user:andy";
const WEB = "albernhagen/web";
const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "trunk",
  private: false,
  url: `https://github.com/${fullName}`,
});

describe("BaselineSettingsService (AI-694)", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  const applyRecorded = vi.fn();
  const retryLater = vi.fn();
  const service = () => new BaselineSettingsService(tracker, host, { applyRecorded, retryLater });

  beforeEach(async () => {
    applyRecorded.mockReset();
    tracker = new InMemoryWorkTracker();
    host = new InMemoryCodeHost([repo(WEB), repo(BASELINE_SOURCE)]);
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB, BASELINE_SOURCE] });
  });

  it("GivenTheOwner_WhenApplied_ThenTheRepoDefaultBranchRecordIsApplied", async () => {
    applyRecorded.mockResolvedValue({ repo: WEB, result: "applied", sections: [] });
    expect(await service().apply("web", "Albernhagen/Web", OWNER)).toEqual({
      repo: WEB,
      result: "applied",
      error: null,
      ticket: null,
      changed: [],
      requiredChecks: null,
      closedTicket: null,
    });
    expect(applyRecorded).toHaveBeenCalledWith(WEB, "trunk");
  });

  it("GivenAnApplyThatWroteSettings_WhenApplied_ThenWhatChangedTheChecksAndTheClosedTicketAreReturned", async () => {
    applyRecorded.mockResolvedValue({
      repo: WEB,
      result: "applied",
      changed: ['Ruleset "protect-main"'],
      closedTicket: "WEB-3",
      sections: [
        {
          section: "ruleset",
          status: "ok",
          diffs: [],
          live: {
            rules: [
              {
                type: "required_status_checks",
                parameters: { required_status_checks: [{ context: "test" }, { context: "lint" }] },
              },
            ],
          },
        },
      ],
    });
    expect(await service().apply("web", WEB, OWNER)).toMatchObject({
      changed: ['Ruleset "protect-main"'],
      requiredChecks: ["lint", "test"],
      closedTicket: "WEB-3",
    });
  });

  it("GivenAFailure_WhenApplied_ThenTheReasonAndItsTicketAreReturned", async () => {
    applyRecorded.mockResolvedValue({
      repo: WEB,
      result: "failed",
      error: "rulesets: HTTP 403",
      ticket: "WEB-3",
    });
    expect(await service().apply("web", WEB, OWNER)).toMatchObject({
      result: "failed",
      error: "rulesets: HTTP 403",
      ticket: "WEB-3",
    });
  });

  it("GivenANonOwnerAForeignRepoOrTheSource_WhenApplied_ThenRefusedAndNothingRuns", async () => {
    await expect(service().apply("web", WEB, "system")).rejects.toThrow(/only the owner/);
    await expect(service().apply("web", "someone/else", OWNER)).rejects.toThrow(
      /not one of this project's repos/,
    );
    await expect(service().apply("web", BASELINE_SOURCE, OWNER)).rejects.toThrow(
      /platform source repo/,
    );
    await expect(
      new BaselineSettingsService(tracker, null, null).apply("web", WEB, OWNER),
    ).rejects.toThrow(/GitHub isn't connected/);
    expect(applyRecorded).not.toHaveBeenCalled();
  });

  describe("when an update PR closes unmerged", () => {
    const stub = (open: unknown[] | null) => ({
      getRepo: (name: string) => Promise.resolve(repo(name)),
      listOpenPullRequests: vi.fn(() => Promise.resolve(open as never)),
    });

    it("GivenNoOtherUpdatePrOpen_WhenClosed_ThenTheRecordedSettingsAreRestored", async () => {
      applyRecorded.mockResolvedValue({ repo: WEB, result: "applied", sections: [] });
      const host = stub([]);
      await new BaselineSettingsService(tracker, host, {
        applyRecorded,
        retryLater,
      }).afterUpdateClosed(WEB);
      expect(host.listOpenPullRequests).toHaveBeenCalledWith(WEB, "baseline/update-");
      expect(applyRecorded).toHaveBeenCalledWith(WEB, "trunk");
    });

    it("GivenANewerUpdatePrOpenOrAnUnreadableList_WhenClosed_ThenNothingIsWritten", async () => {
      const newer = [{ number: 8, branch: "baseline/update-abc1234" }];
      for (const open of [newer, null]) {
        const svc = new BaselineSettingsService(tracker, stub(open), { applyRecorded, retryLater });
        expect(await svc.afterUpdateClosed(WEB)).toBeNull();
      }
      expect(applyRecorded).not.toHaveBeenCalled();
    });

    it("GivenTheRestoreThrows_WhenClosed_ThenItIsLoggedNotThrown", async () => {
      applyRecorded.mockRejectedValue(new Error("boom"));
      const svc = new BaselineSettingsService(tracker, stub([]), { applyRecorded, retryLater });
      expect(await svc.afterUpdateClosed(WEB)).toBeNull();
    });
  });
});
