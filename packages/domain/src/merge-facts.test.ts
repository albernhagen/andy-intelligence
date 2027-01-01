import type { HeadCheck, RequiredCheck } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { REVIEW_CHECKS } from "./gate";
import {
  headPassesChecks,
  headPassesMainRed,
  mainChecksOf,
  prFacts,
  readMainChecks,
  upToDateFor,
} from "./merge-facts";

const required: RequiredCheck[] = [
  { name: "ci", sourceId: "15368" },
  { name: "lint", sourceId: null },
  // Required on PRs, never run on a push to the default branch.
  { name: "adversarial-review", sourceId: "15368" },
];
const check = (name: string, over: Partial<HeadCheck> = {}): HeadCheck => ({
  name,
  status: "completed",
  conclusion: "success",
  sourceId: "15368",
  ...over,
});
const listing = (...items: HeadCheck[]) => ({ items, complete: true });

describe("mainChecksOf", () => {
  it("GivenEveryRequiredCheckPassedOnMainsHead_WhenRead_ThenPassedAndReviewChecksAreNotWaitedFor", () => {
    expect(mainChecksOf(required, listing(check("ci"), check("lint")))).toEqual({
      state: "passed",
      failing: [],
    });
  });

  it("GivenACodeScanningTool_WhenMainsStateRead_ThenItIsLeftOut", () => {
    const scan = [...required, { name: "CodeQL", sourceId: null, codeScanning: true }];
    const checks = listing(check("ci"), check("lint"), check("CodeQL", { conclusion: "failure" }));
    expect(mainChecksOf(scan, checks)).toEqual({ state: "passed", failing: [] });
    expect(mainChecksOf(scan, listing(check("ci"), check("lint")))).toEqual({
      state: "passed",
      failing: [],
    });
  });

  it("GivenARequiredCheckFailed_WhenRead_ThenFailedNamingIt", () => {
    const checks = listing(check("ci", { conclusion: "failure" }), check("lint"));
    expect(mainChecksOf(required, checks)).toEqual({ state: "failed", failing: ["ci"] });
  });

  it("GivenARequiredCheckStillRunningOrNotReportedYet_WhenRead_ThenRunningNotRed", () => {
    const running = listing(check("ci", { status: "in_progress", conclusion: null }));
    expect(mainChecksOf(required, running)).toEqual({ state: "running", failing: [] });
  });

  it("GivenAFailedCheckBeingReRun_WhenRead_ThenRunningNotRed", () => {
    const checks = listing(
      check("ci", { conclusion: "failure" }),
      check("ci", { status: "queued", conclusion: null }),
      check("lint"),
    );
    expect(mainChecksOf(required, checks)?.state).toBe("running");
  });

  it("GivenAFailureFromAnUntrustedReporter_WhenRead_ThenItDoesNotCount", () => {
    const checks = listing(check("ci"), check("ci", { conclusion: "failure", sourceId: "999" }));
    expect(mainChecksOf(required, listing(...checks.items, check("lint")))?.state).toBe("passed");
  });

  it("GivenAListingCutShortWithNoFailure_WhenRead_ThenUnknown", () => {
    expect(mainChecksOf(required, { items: [check("ci")], complete: false })).toBeNull();
  });

  it("GivenNoRequiredChecks_WhenRead_ThenPassed", () => {
    expect(mainChecksOf([], listing())).toEqual({ state: "passed", failing: [] });
  });
});

describe("readMainChecks", () => {
  it("GivenNoTip_WhenRead_ThenUnknownWithNoHostRead", async () => {
    const host = { listRequiredChecks: vi.fn(), listHeadChecks: vi.fn() };
    expect(await readMainChecks(host, "o/r", "main", null, "test")).toBeNull();
    expect(host.listHeadChecks).not.toHaveBeenCalled();
  });

  it("GivenAHostReadFails_WhenRead_ThenUnknown", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const host = {
      listRequiredChecks: vi.fn().mockRejectedValue(new Error("502")),
      listHeadChecks: vi.fn().mockResolvedValue(listing()),
    };
    expect(await readMainChecks(host, "o/r", "main", "abc", "test")).toBeNull();
  });

  it("GivenTheTip_WhenRead_ThenTheTipsChecksAreJudged", async () => {
    const host = {
      listRequiredChecks: vi.fn().mockResolvedValue([
        { name: "ci", sourceId: null },
        { name: REVIEW_CHECKS[0], sourceId: null },
      ]),
      listHeadChecks: vi.fn().mockResolvedValue(listing(check("ci", { conclusion: "timed_out" }))),
    };
    expect(await readMainChecks(host, "o/r", "main", "abc", "test")).toEqual({
      state: "failed",
      failing: ["ci"],
    });
    expect(host.listHeadChecks).toHaveBeenCalledWith("o/r", "abc", ["ci"]);
  });
});

describe("headPassesChecks (AI-596)", () => {
  it("GivenEveryRedCheckPassedOnTheHead_WhenAsked_ThenTrue", () => {
    expect(headPassesChecks(["ci", "lint"], required, listing(check("ci"), check("lint")))).toBe(
      true,
    );
  });

  it.each<[string, HeadCheck[]]>([
    ["failed", [check("ci", { conclusion: "failure" })]],
    ["still running", [check("ci", { status: "in_progress", conclusion: null })]],
    ["passed once, failed once", [check("ci"), check("ci", { conclusion: "failure" })]],
    ["from another reporter", [check("ci", { sourceId: "999" })]],
    ["missing", []],
  ])("GivenTheRedCheck%sOnTheHead_WhenAsked_ThenFalse", (_, items) => {
    expect(headPassesChecks(["ci"], required, listing(...items))).toBe(false);
  });

  it("GivenARedCheckNotRequiredOnThePrsBranch_WhenAsked_ThenFalse", () => {
    expect(headPassesChecks(["e2e"], required, listing(check("e2e")))).toBe(false);
  });

  it("GivenACutShortListingWithoutTheCheck_WhenAsked_ThenUnknown", () => {
    expect(
      headPassesChecks(["ci"], required, { items: [check("lint")], complete: false }),
    ).toBeNull();
  });

  it("GivenACutShortListingWithAFailure_WhenAsked_ThenFalse", () => {
    const items = [check("lint", { conclusion: "failure" })];
    expect(headPassesChecks(["ci", "lint"], required, { items, complete: false })).toBe(false);
  });

  it("GivenMainNotRedOrUnread_WhenAsked_ThenTrueOrUnknown", () => {
    expect(headPassesMainRed({ state: "passed", failing: [] }, required, listing())).toBe(true);
    expect(headPassesMainRed(null, required, listing(check("ci")))).toBeNull();
    expect(
      headPassesMainRed({ state: "failed", failing: ["ci"] }, required, listing(check("ci"))),
    ).toBe(true);
  });
});

describe("upToDateFor and prFacts (AI-607)", () => {
  const pr = { number: 7, headSha: "h" };
  it("GivenATip_WhenTheHostAnswersOrFails_ThenItsAnswerOrNull", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const host = { headContains: vi.fn(async () => false) };
    expect(await upToDateFor(host, "o/r", pr, "t", "test")).toBe(false);
    expect(await upToDateFor(host, "o/r", pr, null, "test")).toBeNull();
    host.headContains.mockRejectedValueOnce(new Error("502"));
    expect(await upToDateFor(host, "o/r", pr, "t", "test")).toBeNull();
  });

  it("GivenAPrWithOrWithoutTheFacts_WhenRead_ThenLabelsAndConflictsOrNull", () => {
    const head = { required, checks: listing() };
    expect(prFacts({ labels: ["x"], conflicts: true }, head)).toEqual({
      labels: ["x"],
      conflicts: true,
      acceptedHead: false,
    });
    expect(prFacts({}, head)).toEqual({ labels: null, conflicts: null, acceptedHead: false });
  });

  it("GivenARequiredCheckAcceptedOnTheHead_WhenRead_ThenOnlyItsOwnSourceCounts (AI-1520)", () => {
    const accepted = (name: string, sourceId = "15368") =>
      prFacts(
        { labels: [] },
        { required, checks: listing(check(name, { reason: "accepted", sourceId })) },
      ).acceptedHead;
    expect(accepted("adversarial-review")).toBe(true);
    expect(accepted("lint", "9")).toBe(true); // its rule names no source
    expect(accepted("adversarial-review", "9")).toBe(false);
    expect(accepted("security-review")).toBe(false); // not required
  });
});
